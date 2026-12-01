const { execFileSync } = require('node:child_process');

// Release versions are set by the release script (TAB_VERSION, TAB_VERSION_CODE), for example
// 2026.12.01-35122: the UTC date and the number of 2-second ticks since UTC midnight.
// Local builds show "dev". Everything else comes from app.json.
const RELEASE_TAG = /^[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9]{1,5}$/;
const DAY_MS = 86_400_000;
const TICKS_PER_DAY = 43_200;

/** 2026.12.01-35122 -> 109158322: whole UTC days since 2020-01-01, times 43200, plus the tick. */
function versionCode(tag) {
  const [year, month, day, tick] = tag.split(/[.-]/).map(Number);
  const days = (Date.UTC(year, month - 1, day) - Date.UTC(2020, 0, 1)) / DAY_MS;
  return days * TICKS_PER_DAY + tick;
}

/** Highest version code of all release tags, so development builds install over releases; 1 without any. */
function latestTagVersionCode() {
  try {
    const tags = execFileSync('git', ['tag', '--list'], {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const codes = tags
      .split('\n')
      .map((tag) => tag.trim())
      .filter((tag) => RELEASE_TAG.test(tag))
      .map(versionCode);
    return Math.max(1, ...codes);
  } catch {
    return 1;
  }
}

module.exports = ({ config }) => ({
  ...config,
  version: process.env.TAB_VERSION ?? 'dev',
  android: {
    ...config.android,
    versionCode: Number(process.env.TAB_VERSION_CODE ?? latestTagVersionCode()),
  },
});
