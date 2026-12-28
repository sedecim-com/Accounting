import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');

interface FirebaseHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

interface FirebaseRewrite {
  source: string;
  destination?: string;
  run?: { serviceId: string; region: string };
}

interface FirebaseConfig {
  hosting: {
    public: string;
    headers: FirebaseHeaderRule[];
    rewrites: FirebaseRewrite[];
  };
}

function readJson(filename: string): FirebaseConfig {
  return JSON.parse(fs.readFileSync(path.join(ROOT, filename), 'utf8')) as FirebaseConfig;
}

function sha256File(filename: string): string {
  return createHash('sha256').update(fs.readFileSync(path.join(ROOT, filename))).digest('hex');
}

describe('Firebase Hosting configuration and non-destructive selector', () => {
  it.each(['firebase.json', 'firebase.hosting-only.json'])(
    '%s declares required security headers (CSP, HSTS, X-Frame-Options, nosniff)',
    (filename) => {
      const cfg = readJson(filename);
      const catchAll = cfg.hosting.headers.find((h) => h.source === '**');
      expect(catchAll).toBeDefined();
      const map = new Map(catchAll!.headers.map((h) => [h.key, h.value]));

      const csp = map.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'none'");

      expect(map.get('Strict-Transport-Security')).toContain('max-age=31536000');
      expect(map.get('X-Frame-Options')).toBe('DENY');
      expect(map.get('X-Content-Type-Options')).toBe('nosniff');
      expect(map.get('Referrer-Policy')).toBe('no-referrer');
      expect(map.get('Permissions-Policy')).toContain('camera=()');
    },
  );

  it('routes /auth/** and /v1/** through mnemosine-gateway and never rewrites /metrics', () => {
    const cfg = readJson('firebase.json');
    const authRewrite = cfg.hosting.rewrites.find((r) => r.source === '/auth/**');
    const v1Rewrite = cfg.hosting.rewrites.find((r) => r.source === '/v1/**');
    const metricsRewrite = cfg.hosting.rewrites.find((r) => r.source.includes('metrics'));

    expect(authRewrite?.run?.serviceId).toBe('mnemosine-gateway');
    expect(v1Rewrite?.run?.serviceId).toBe('mnemosine-gateway');
    expect(metricsRewrite).toBeUndefined();
  });

  it('selects firebase.json by default and never mutates firebase.json when hosting_only=true', () => {
    const beforeHash = sha256File('firebase.json');

    const defaultRun = spawnSync('bash', [path.join(ROOT, 'scripts/select-firebase-config.sh'), '--hosting-only', 'false'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(defaultRun.status).toBe(0);
    expect(defaultRun.stdout.trim()).toBe('firebase.json');

    const hostingOnlyRun = spawnSync('bash', [path.join(ROOT, 'scripts/select-firebase-config.sh'), '--hosting-only', 'true'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(hostingOnlyRun.status).toBe(0);
    expect(hostingOnlyRun.stdout.trim()).toBe('firebase.hosting-only.json');

    const afterHash = sha256File('firebase.json');
    expect(afterHash).toBe(beforeHash);
  });

  it('rejects invalid --hosting-only values with exit code 2', () => {
    const invalidRun = spawnSync('bash', [path.join(ROOT, 'scripts/select-firebase-config.sh'), '--hosting-only', 'maybe'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(invalidRun.status).toBe(2);
  });
});
