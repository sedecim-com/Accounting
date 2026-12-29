import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { Command } from 'commander';
import { buildCommandManifest, CommandManifestError } from '../../../src/cli/command-manifest.js';
import { auditLocality, LOCALITY_BASELINE } from '../../../src/cli/kernel/locality-baseline.js';
import { declareRisk, localityOf, riskOf, type RiskDeclaration } from '../../../src/cli/kernel/risk.js';
import { program as shippedProgram } from '../../../src/cli/mnemosine.js';

// ============================================================
// LOCALITY IN THE DECLARATION (MNE-001-694, #952 stage 1)
//
// A leaf says where it can run, which of its parameters name a file on the
// caller's machine, and whether it needs a terminal or runs for long. The
// manifest publishes it, and the leaves that do not say it yet are a baseline
// that only goes down.
// ============================================================

function tree(): Command {
  return new Command('mnemosine');
}

function leaf(parent: Command, name: string, decl: RiskDeclaration | null): Command {
  const cmd = parent.command(name).action(() => undefined);
  return decl ? declareRisk(cmd, decl) : cmd;
}

describe('declareRisk takes a locality', () => {
  it('resolves an absent locality to null and fills the defaults of a declared one', () => {
    const root = tree();
    const bare = leaf(root, 'bare', { risk: 'lectura' });
    const served = leaf(root, 'served', { risk: 'lectura', remote: 'server' });
    const full = leaf(root, 'full', {
      risk: 'escritura',
      remote: 'local-only',
      fileInputs: ['file'],
      fileOutputs: ['output'],
      interactive: true,
      longRunning: true,
    });

    expect(localityOf(riskOf(bare)!)).toBeNull();
    expect(localityOf(riskOf(served)!)).toEqual({
      remote: 'server',
      fileInputs: [],
      fileOutputs: [],
      interactive: false,
      longRunning: false,
    });
    expect(localityOf(riskOf(full)!)).toEqual({
      remote: 'local-only',
      fileInputs: ['file'],
      fileOutputs: ['output'],
      interactive: true,
      longRunning: true,
    });
  });

  it('refuses half a locality: any field without remote throws at registration', () => {
    const halves: Array<Partial<RiskDeclaration>> = [
      { fileInputs: ['file'] },
      { fileOutputs: ['output'] },
      { interactive: true },
      { longRunning: false },
    ];
    for (const half of halves) {
      expect(() => leaf(tree(), 'half', { risk: 'lectura', ...half }), JSON.stringify(half)).toThrow(/remote/);
    }
  });
});

describe('the manifest publishes the locality', () => {
  it('as null when undeclared and as one object when declared', () => {
    const root = tree();
    leaf(root, 'bare', { risk: 'lectura' });
    leaf(root, 'import', { risk: 'escritura', remote: 'server', fileInputs: ['file'], longRunning: true })
      .argument('<file>', 'file');
    leaf(root, 'export', { risk: 'lectura', remote: 'local-only', fileOutputs: ['output'] })
      .option('-o, --output <path>', 'file');
    const byPath = new Map(buildCommandManifest(root).commands.map((c) => [c.path, c.locality]));

    expect(byPath.get('bare')).toBeNull();
    expect(byPath.get('import')).toEqual({
      remote: 'server',
      file_inputs: ['file'],
      file_outputs: [],
      interactive: false,
      long_running: true,
    });
    expect(byPath.get('export')).toEqual({
      remote: 'local-only',
      file_inputs: [],
      file_outputs: ['output'],
      interactive: false,
      long_running: false,
    });
  });

  it('fails closed when a file parameter names no option or argument of the leaf', () => {
    const root = tree();
    leaf(root, 'load', { risk: 'escritura', remote: 'server', fileInputs: ['path'] }).option('--file <path>', 'f');
    leaf(root, 'dump', { risk: 'lectura', remote: 'server', fileOutputs: ['out'] });

    let error: unknown;
    try {
      buildCommandManifest(root);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CommandManifestError);
    expect((error as CommandManifestError).code).toBe('unknown-file-parameter');
    expect((error as CommandManifestError).subjects).toEqual(['dump out', 'load path']);
  });
});

describe('the locality baseline', () => {
  it('reports a new leaf without locality and an entry that now declares', () => {
    const root = tree();
    leaf(root, 'old', { risk: 'lectura' });
    leaf(root, 'new', { risk: 'lectura' });
    leaf(root, 'done', { risk: 'lectura', remote: 'server' });

    expect(auditLocality(root, ['done', 'gone', 'old'])).toEqual({ missing: ['new'], obsolete: ['done', 'gone'] });
  });

  it('a leaf of the shipped tree without locality is in the baseline: a new command declares it', () => {
    expect(
      auditLocality(shippedProgram).missing,
      'Declare remote (and fileInputs, fileOutputs, interactive, longRunning where they apply) in declareRisk. ' +
        'The baseline in src/cli/kernel/locality-baseline.ts does not grow.'
    ).toEqual([]);
  });

  it('keeps no dead entries: a leaf that declares leaves the baseline', () => {
    expect(
      auditLocality(shippedProgram).obsolete,
      'These declare a locality now, or are gone: delete them from LOCALITY_BASELINE.'
    ).toEqual([]);
  });

  it('is sorted by code point and has no duplicates, so a deletion is a one-line diff', () => {
    const sorted = [...LOCALITY_BASELINE].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(LOCALITY_BASELINE).toEqual(sorted);
    expect(new Set(LOCALITY_BASELINE).size).toBe(LOCALITY_BASELINE.length);
  });

  it('is frozen: a subset of the photo taken the day it was born, not a count', () => {
    // A count lets a fixed line be swapped for a new one. The photo is the
    // baseline of MNE-001-694 as short hashes (sha256 of the path, 8 hex),
    // 314 of them: when a line leaves the baseline the photo stays as it is.
    const PHOTO = new Set(
      (
        '3ee1e0c7 06d120e6 1c078ce6 7ba5cad7 5eb94168 90a5334b 5a9dd78b dff0892b 54b281d8 b6fc89d6 d25f48d6 ' +
        '3635a4cf 89587074 0f47bb7b 614d064a af1d06c9 6ebf0f9b 65f7ccad fb780bcb c09155c0 077d415a adfdadf8 ' +
        '400ee849 3c25a6dd 1ca80ddd d7338c67 ff29e701 49b95615 96e0bbc3 cc9a0fc7 f610e0ee c2eb2377 1dc5ffcb ' +
        '228dbe65 8ee47410 a1f1d18f e2cdbe92 1b8effc9 202cdd4d fdbf43e4 f11bebe3 9c089c96 9ab535bb 07dd53c9 ' +
        '6d553848 9fdc1b34 68b34081 cec31d59 2a8de5f8 977df381 2815b7a3 6e90db97 27a36277 7e11dd3e 437c0c04 ' +
        'bb50e0c8 0400ba7b ac4d5b86 4fe2aaa2 4465d8ec 65b19683 4210ad46 0062105a 1bef7078 4ff4f429 c26987ff ' +
        'ee38c69b 35056364 b67f0471 1a70fc5f 760526fd 519e941a 7fee70be 7cc1676d 48aa5a69 0fb8a20c 61c6523a ' +
        '7ef3e5fa 30b99fcc c9ebd46a 1f27fadd d7ab5932 584bd9f1 a9d912e2 14dadb85 f0c6e476 d3c3a9a4 2b73cb3d ' +
        '8ea8da4d 9086cc0b 64e69d4f d23f129c 08103dd2 a8042a18 007fc600 d8a32207 cd0a1cfb d872b5d7 e9c72a9b ' +
        '310ff200 833e6d67 c9840301 b86e940d 8245d752 a5a1b7e6 cf65cbc0 16ccde0f b6b54201 1492a524 748a0b29 ' +
        '4e080821 6e89ccbc 3d4bd5eb 3cd4b514 f107153f d16d0f9b 6e92c4d7 20c6bf42 2077845f 6c14c051 9f033e43 ' +
        '78846099 5e5340bf 34ad3d42 6e4fd05d 78c8f681 264a0d8e 61d042b3 5e54815a 72f4be89 bd949e87 ecfaf1e1 ' +
        '50a55b12 17519e36 21d7d641 665e7dcd 77f8330d ca9d066e cf59e490 5c85d6c0 34f18899 9e5c4818 2cc49785 ' +
        '4c768191 92e7f6d1 5162da73 88c6915d 888b0777 709c2e5e cbf6daa8 d94fcb47 1794ea52 81c381e3 8ce8a7f8 ' +
        '91603f8d c4711a39 bc5aecaf e8ef959b 222265cc eaa1bd92 590b397b 4413c950 49aeb78f 8bb2dc77 0cb16c38 ' +
        '3119f5eb cb32e1c1 54229c66 ec13580f ba533e15 6e8c95b2 f2f48892 31bb80bb 7062a541 f5158813 34830ecc ' +
        '6eb7f2ea 3eac1afd 1a2dfb80 8e820cfd 48eb46e6 8ebacbf9 68aaea7e 88cccf1b 2e95316f b3b7937e ea8d5b37 ' +
        '3a6e1c47 bc5d3493 816c0135 98d45516 ddb4baed 6624c33a 0ef0552b 51e39557 b7456ba6 390fa84c 8b0b7dc1 ' +
        '70233b83 400c5b19 39693c5a 69b50c9c 4905ea3f daf74d54 07598c36 6b21ef64 d00525dd 78a7746d 5a89eb09 ' +
        '059d4967 550a0796 43e06097 ab7ae2e2 92c504aa 7f629c46 2f049e16 bd31419d 0db3f71b 90692546 97d6a90b ' +
        '3cb5eefc 882f5661 a14267d0 19b408a1 dafa3ece 39daf755 4d7cd515 25a1b54e bcea7c51 0b929bfb ca0c5a3b ' +
        '9e720308 4dd168af 2f965fb7 444c77d6 94c82b82 60129d60 5c40f6bc afa18cb6 b3c7af67 dd699876 1acbc585 ' +
        '9259367c a32c07d7 287cd72f dc1bdb89 0404c91e ff09beb9 35901b22 a0d8b919 07b1402f 105cfe55 dd812769 ' +
        'd43ce756 6137bb7d e8ed40c8 62f0b291 a41e8d5f ca33e9b2 57063a6c 10a70db3 3b3d0a68 6949a176 6a88f621 ' +
        '50b6bb6f e66b0274 109b2df9 c97ace4c 7ded19e8 892c392b 2a126b49 b6984744 1403c334 dbdf14f9 d9c23fda ' +
        '993bad70 dd24e301 10a640f1 97e1af66 1225ae6c 65f085ce 6f26a60a 57b45a27 073c1634 d81772bf 68a22fc1 ' +
        'f0b22979 c888a62e dd54ddf4 0a4e4c29 b5a33721 eab36e13 573e8c8a 3d1e86ab 87cc5d9f 058b692d e945b5b2 ' +
        'aa0edea5 dfc79353 b1059144 c6f804a5 f7a8898d 3357fb9e de646b63 6835b722 61e384f7 d46b97ab caa029bd ' +
        'dc202cd6 f2529785 54843b62 d2c6a471 ea7b6acb 20243054'
      ).split(' ')
    );
    expect(PHOTO.size).toBe(314);
    const hash = (path: string): string => createHash('sha256').update(path).digest('hex').slice(0, 8);
    expect(
      LOCALITY_BASELINE.filter((path) => !PHOTO.has(hash(path))),
      'LOCALITY_BASELINE only goes down: these paths were not in it the day it was frozen'
    ).toEqual([]);
  });

  it('the leaves declared with it say what the owner decided or what they are by nature', () => {
    const declared = buildCommandManifest(shippedProgram).commands.filter((c) => c.locality !== null);
    const local = (over: object = {}) => ({
      remote: 'local-only',
      file_inputs: [],
      file_outputs: [],
      interactive: false,
      long_running: false,
      ...over,
    });
    expect(Object.fromEntries(declared.map((c) => [c.path, c.locality]))).toEqual({
      ask: local(),
      // MNE-001-850 · they read and write the database only.
      'annual income-tax record': local({ remote: 'server', file_outputs: ['output'] }),
      'annual income-tax show': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-885 part 2: a new leaf declares its locality. It reads the database only.
      'asset book diff': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-917: a new leaf declares its locality. It reads the database only.
      'asset tax-schedule export': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-886 part 1: new leaves declare their locality. They read the database only.
      'asset list': local({ remote: 'server', file_outputs: ['output'] }),
      'asset show': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-886 part 2: asset reconcile reads the database only.
      'asset reconcile': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1348: it reads the bank's data of the company and writes the bank file, both on this machine.
      'pay-run deposit generate': local({ remote: 'server', file_inputs: ['file'], file_outputs: ['output'] }),
      // MNE-001-1269: asset import reads the CSV on this machine and writes the database only.
      'asset import': local({ remote: 'server', file_inputs: ['file'], file_outputs: ['output'] }),
      // MNE-001-1061: a new leaf declares its locality. It only writes the database, and takes no file.
      'asset sale apply': local({ remote: 'server' }),
      // MNE-001-887: a new leaf declares its locality. It writes the database only.
      'asset category create': local({ remote: 'server', file_outputs: ['output'] }),
      chat: local({ interactive: true }),
      // MNE-001-869: a new leaf declares its locality. It only writes the database: one append-only row.
      'closing attestation record': local({ remote: 'server', file_outputs: ['output'] }),
      completion: local(),
      // MNE-001-852: new leaves declare their locality. They read the database only.
      'deferred-revenue list': local({ remote: 'server', file_outputs: ['output'] }),
      'deferred-revenue show': local({ remote: 'server', file_outputs: ['output'] }),
      'deferred-revenue gap show': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1259 (#1456): new leaves declare their locality. They read the database only.
      'draft list': local({ remote: 'server', file_outputs: ['output'] }),
      'draft show': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1262: it reads the database only, as `entry explain` does.
      'draft explain': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1260: they only write the database, and --yes answers the confirmation of approve.
      'draft approve': local({ remote: 'server', file_outputs: ['output'] }),
      'draft reject': local({ remote: 'server', file_outputs: ['output'] }),
      // Decision review #1515 · they read and write the database only.
      'employee opening-ytd add': local({ remote: 'server', file_outputs: ['output'] }),
      'employee opening-ytd list': local({ remote: 'server', file_outputs: ['output'] }),
      // Decision review #1502 · they read and write the database only.
      'employee benefit-terms set': local({ remote: 'server', file_outputs: ['output'] }),
      'employee benefit-terms list': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1323: bill edit writes the bill's exchange rate in the database only.
      'bill edit': local({ remote: 'server' }),
      // MNE-001-1325: it only writes the database, and --yes answers its confirmation.
      'bill support add': local({ remote: 'server' }),
      // MNE-001-1249: it reads and writes the database only.
      'bill inbox restore': local({ remote: 'server' }),
      // MNE-001-639 · it writes the database only.
      'entity restore': local({ remote: 'server' }),
      // MNE-001-875 · they read and write the database only.
      'entry explain': local({ remote: 'server', file_outputs: ['output'] }),
      'entry support add': local({ remote: 'server' }),
      'entry support list': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-595: a new leaf declares its locality. It only writes the database, and --yes answers its confirmation.
      'entry trace record': local({ remote: 'server' }),
      // MNE-001-915 · it reads the IVA paper and writes one draft to the database only.
      'filing post': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1000: it only writes the database, and --yes answers its confirmation.
      'vendor-credit unapply': local({ remote: 'server' }),
      // MNE-001-1220: it only writes the database, and --yes answers its confirmation.
      // MNE-001-1308: a new leaf declares its locality. It posts one entry.
      'credit-note refund record': local({ remote: 'server' }),
      'credit-note unapply': local({ remote: 'server' }),
      'credit-note void': local({ remote: 'server' }),
      // MNE-001-1306: it writes one column of the invoice and its audit row, in the database.
      'invoice line set': local({ remote: 'server' }),
      // MNE-001-1204 (#1464): they read and write the database only.
      'inventory item create': local({ remote: 'server' }),
      'inventory item list': local({ remote: 'server', file_outputs: ['output'] }),
      'inventory item show': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-884: it writes one draft in the database, and takes no file.
      'annual inventory close': local({ remote: 'server' }),
      // MNE-001-1205 (#1464): it writes the database only.
      'inventory opening record': local({ remote: 'server' }),
      // MNE-001-1206 (#1464): it writes the database only.
      'inventory receipt record': local({ remote: 'server' }),
      // MNE-001-1209 (#1464): it writes the database only, and --yes answers its confirmation.
      'inventory sale assign': local({ remote: 'server' }),
      // MNE-001-1211 (#1464): it writes one draft in the database only.
      'inventory count record': local({ remote: 'server' }),
      // MNE-001-1212 (#1464): so does this one.
      'inventory nrv record': local({ remote: 'server' }),
      // MNE-001-1214 (#1464): it reads the database only.
      'inventory reconcile': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1215 (#1464): so do the three reports of the engine.
      'inventory card show': local({ remote: 'server', file_outputs: ['output'] }),
      'inventory valuation show': local({ remote: 'server', file_outputs: ['output'] }),
      'inventory cost-of-sales show': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-849: a new leaf declares its locality. It only writes the database, and takes no file.
      'ptu accrue': local({ remote: 'server' }),
      init: local({ interactive: true }),
      // MNE-001-430 (#441): it uses the vault of this machine and calls the SAT for as long as the firm has entities.
      'sat download sync': local({ long_running: true }),
      // MNE-001-429 (#441) · the approval of unattended e.firma use: a person at this terminal gives it.
      'sat unattended approve': local({ interactive: true }),
      'sat unattended withdraw': local(),
      // MNE-001-306 · they read and write the database only; import reads the CSV the caller supplies.
      'inpc check': local({ remote: 'server', file_outputs: ['output'] }),
      'inpc import': local({ remote: 'server', file_inputs: ['file'], file_outputs: ['output'] }),
      // MNE-001-1267 and MNE-001-1268 · they write the database only; they read the CSV the caller supplies, and --yes answers the confirmation.
      'customer import': local({ remote: 'server', file_inputs: ['file'], file_outputs: ['output'] }),
      'vendor import': local({ remote: 'server', file_inputs: ['file'], file_outputs: ['output'] }),
      'inpc list': local({ remote: 'server', file_outputs: ['output'] }),
      lang: local(),
      login: local({ interactive: true }),
      logout: local(),
      // MNE-001-744 · it reads the database only.
      'payment show': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-951 · it writes the database only, and --yes answers its confirmation.
      // MNE-001-1342: a new leaf declares its locality. It reads the database only.
      'pending show': local({ remote: 'server', file_outputs: ['output'] }),
      'period lock': local({ remote: 'server' }),
      // MNE-001-934 · it reads the database only.
      'isr annual-adjustment calculate': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-943 · it reads the database only.
      'ptu allocate': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-943 · they write the database only; --yes answers the confirmation of the second.
      'ptu run': local({ remote: 'server', file_outputs: ['output'] }),
      'ptu void': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-654 · the export, the key file and the copy it writes are this machine's.
      'backup decrypt': local({ file_inputs: ['file'], file_outputs: ['output'] }),
      // MNE-001-969 · the key file and the encrypted folder are this machine's; --yes answers the confirmation.
      'vault key create': local({ file_outputs: ['output'] }),
      'vault key rotate': local({ file_inputs: ['newKeyFile'] }),
      // MNE-001-975 · it reads the .env of the folder and writes the person's own store; --yes answers the confirmation.
      'config approve': local({}),
      'web start': local({ file_outputs: ['output'], long_running: true }),
      // MNE-001-888 · they write a draft and its audit row to the database only.
      'prepaid cancel': local({ remote: 'server', file_outputs: ['output'] }),
      'deferred-revenue cancel': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-871 · it reads the database only.
      'statement equity show': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-874 · it reads the database only.
      'tie-out check': local({ remote: 'server', file_outputs: ['output'] }),
      // #1321 · it reads the database only.
      'obligation list': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-630 · it writes one row to the database only.
      'filing balance record': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1265 · it reads the database only.
      'filing list': local({ remote: 'server', file_outputs: ['output'] }),
      // MNE-001-1264 · it reads the database only.
      portfolio: local({ remote: 'server', file_outputs: ['output'] }),
    });
  });
});
