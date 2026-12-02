// Copyright 2019 Google LLC
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//    http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import * as execa from 'execa';
import * as path from 'path';
import * as fs from 'fs';
import * as gaxios from 'gaxios';
import * as minimist from 'yargs-parser';
import {Generator} from './generator';
import {DISCOVERY_URL, ChangeSet} from './download';

export enum Semverity {
  PATCH = 1,
  MINOR = 2,
  MAJOR = 3,
}

export interface Changelog {
  title: string;
  description: string;
  semverity: Semverity;
}

export interface SynthOptions {
  useCache?: boolean;
}

export async function synth(options: SynthOptions = {}) {
  const gen = new Generator();
  let changeSets: ChangeSet[] = [];
  if (!options.useCache) {
    console.log('Removing old APIs...');
    changeSets = await gen.generateAllAPIs(DISCOVERY_URL, false);
  }
  const statusResult = await execa('git', ['status', '--porcelain']);
  const status = statusResult.stdout;
  const statusFiles = status.split('\n').map(x => x.slice(3));
  const apiDir = path.resolve('./src/apis');
  const files = fs.readdirSync(apiDir);
  const githubToken = process.env.GITHUB_TOKEN;
  if (!githubToken) {
    throw new Error('please include a GITHUB_TOKEN');
  }
  const repository = process.env.GITHUB_REPOSITORY;
  const repositoryOwner = process.env.GITHUB_REPOSITORY_OWNER;
  if (!repository || !repositoryOwner) {
    throw new Error(
      'GITHUB_REPOSITORY and GITHUB_REPOSITORY_OWNER are required',
    );
  }
  // only set these while running in the GitHub Actions environment
  if (process.env.GITHUB_ACTIONS) {
    await execa('git', [
      'config',
      '--global',
      'user.email',
      '41898282+github-actions[bot]@users.noreply.github.com',
    ]);
    await execa('git', [
      'config',
      '--global',
      'user.name',
      'github-actions[bot]',
    ]);
    await execa('git', ['config', '--global', 'pack.threads', '2']);
    await execa('git', ['config', '--global', 'pack.windowMemory', '128m']);
    await execa('git', ['config', '--global', 'pack.packSizeLimit', '256m']);
    await execa('git', ['config', '--global', 'pack.deltaCacheSize', '128m']);
    await execa('git', ['config', '--global', 'http.postBuffer', '524288000']);
    await execa('git', ['config', '--global', 'http.version', 'HTTP/1.1']);
    await execa('git', ['config', '--global', 'http.lowSpeedLimit', '1000']);
    await execa('git', ['config', '--global', 'http.lowSpeedTime', '600']);
  }
  const dirs = files.filter(f => {
    return (
      fs.statSync(path.join(apiDir, f)).isDirectory() &&
      statusFiles.filter(x => x.startsWith(`src/apis/${f}/`)).length > 0
    );
  });
  console.log(`Changes found in ${dirs.length} APIs`);
  const runId = process.env.GITHUB_RUN_ID || String(Date.now());
  // GitHub keeps GITHUB_RUN_ID unchanged when a workflow run is re-run.
  // Include the attempt number so every retry gets a fresh, non-conflicting branch.
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT || '1';
  const branch = `autodisco-${runId}-${runAttempt}`;
  const changelogs = new Array<string>();
  let totalSemverity = Semverity.PATCH;
  await execa('git', ['checkout', '-B', branch]);
  for (const dir of dirs) {
    const apiChangeSets = changeSets.filter(x => x.api.name === dir);
    const {semverity, changelog} = createChangelog(apiChangeSets);
    changelogs.push(changelog);
    if (semverity > totalSemverity) {
      totalSemverity = semverity;
    }
    const prefix = getPrefix(semverity);
    const postfix = semverity === Semverity.MAJOR ? '!' : '';
    console.log(`Submitting change for ${dir}...`);
    const title = `${prefix}(${dir})${postfix}: update the API`;
    await execa('git', ['add', path.join('src/apis', dir)]);
    const discoveryFiles = statusFiles.filter(x =>
      x.startsWith(`discovery/${dir}-`),
    );
    if (discoveryFiles.length > 0) {
      await execa('git', ['add', '--', ...discoveryFiles]);
    }
    // Write commit message to file, since it might be large enough to
    // cause spawn E2BIG in CI/CD:
    const message = changelog ? `${title}\n\n${changelog}` : title;
    fs.writeFileSync('message.txt', message, 'utf8');
    const commitParams = ['commit', '-F', 'message.txt'];
    await execa('git', commitParams);
    fs.unlinkSync('message.txt');
  }
  // Release generator heap memory so V8 can GC before heavy Git operations
  changeSets.length = 0;
  if (global.gc) {
    global.gc();
  }
  await execa('git', ['add', '-A']);
  const statusAfterAdd = await execa('git', ['status', '--porcelain']);
  if (statusAfterAdd.stdout.trim().length > 0) {
    await execa('git', ['commit', '-m', 'feat: regenerate index files']);
  }
  const generatedCommits = await execa('git', [
    'rev-list',
    '--count',
    'main..HEAD',
  ]);
  if (Number(generatedCommits.stdout.trim()) === 0) {
    console.log('No generated commits; skipping push and pull request.');
    return;
  }
  const prefix = getPrefix(totalSemverity);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await execa('git', ['push', 'origin', branch]);
      break;
    } catch (err) {
      console.warn(`[Git Push Attempt ${attempt}/3 Failed]: ${err}`);
      if (attempt === 3) {
        throw err;
      }
      console.log('Waiting 10 seconds before retrying git push...');
      await new Promise(resolve => setTimeout(resolve, 10000));
    }
  }
  try {
    // Open a review pull request in the authenticated user's own repository.
    await gaxios.request({
      method: 'POST',
      headers: {
        Authorization: `Bearer ${githubToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      url: `https://api.github.com/repos/${repository}/pulls`,
      data: {
        title: `${prefix}: update generated Google APIs`,
        head: `${repositoryOwner}:${branch}`,
        base: 'main',
        body: changelogs.join('\n\n').slice(0, 65000),
      },
    });
  } catch (e) {
    if ((e as gaxios.GaxiosError).response?.data) {
      console.error((e as gaxios.GaxiosError).response?.data);
      if (
        (e as gaxios.GaxiosError).response?.data &&
        (e as gaxios.GaxiosError).response?.data?.errors
      ) {
        /* eslint-disable-next-line no-unsafe-optional-chaining */
        for (const err of (e as gaxios.GaxiosError).response?.data.errors) {
          console.error(err);
        }
      }
    }
    throw e;
  }
  await execa('git', ['checkout', 'main']);
}

/**
 * Given a set of changes, generate a changelog.
 */
export function createChangelog(changeSets: ChangeSet[]) {
  const changelog: string[] = [];
  const semverity = getSemverity(changeSets);
  if (semverity === Semverity.MAJOR) {
    changelog.push('BREAKING CHANGE: This release has breaking changes.');
  }
  for (const changeSet of changeSets) {
    if (changeSet.changes.length > 0) {
      changelog.push(`\n#### ${changeSet.api.id}\n`);
      for (const action of ['DELETED', 'ADDED', 'CHANGED']) {
        const inScope = changeSet.changes.filter(x => x.action === action);
        if (inScope.length > 0) {
          changelog.push(`The following keys were ${action.toLowerCase()}:`);
          for (const r of inScope) {
            changelog.push(`- ${r.keyName}`);
          }
          changelog.push('');
        }
      }
    }
    changelog.push('');
  }
  return {
    semverity,
    changelog: changelog.join('\n'),
  };
}

export function getPrefix(semverity: Semverity) {
  switch (semverity) {
    case Semverity.PATCH:
      return 'fix';
    case Semverity.MINOR:
    case Semverity.MAJOR:
      return 'feat';
  }
}

/**
 * Given a set of changes, figure out if the total
 * changeset is semver patch, minor, or major.
 */
export function getSemverity(changeSets: ChangeSet[]) {
  let semverity = Semverity.PATCH;
  for (const changeSet of changeSets) {
    for (const change of changeSet.changes) {
      let changeSemverity: Semverity;
      switch (change.action) {
        case 'ADDED':
          changeSemverity = Semverity.MINOR;
          break;
        case 'CHANGED':
          changeSemverity = Semverity.PATCH;
          break;
        case 'DELETED':
          changeSemverity = Semverity.MAJOR;
          break;
      }
      if (changeSemverity > semverity) {
        semverity = changeSemverity;
      }
    }
  }
  return semverity;
}

if (require.main === module) {
  const argv = minimist(process.argv.slice(2));
  const useCache = !!argv['use-cache'];
  synth({useCache}).catch(err => {
    console.error(err);
    throw err;
  });
}
