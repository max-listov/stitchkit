/** The owner answers from a phone: `phone` of `createMacosOwnerAsks`, with real signatures. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMacosOwnerAsks,
  type MacosOwnerAsksOptions,
  type MacosOwnerPhoneQuestion,
} from '../src/entrypoints/service-host/macos';
import {
  type MacosOwnerPhoneCheck,
  type MacosOwnerProof,
  OWNER_PHONE_SIGNED_AS,
} from '../src/entrypoints/service-host/macos/contract';
import { createTestMac } from '../src/entrypoints/testing/macos';
import type { UnixPeer } from '../src/internal/local-peer';
import { OwnerChallengeSchema } from '../src/service-host/macos/owner/owner-phone-contract';
import { TEAM } from './support/named-service';

const BUNDLE = 'com.example.messages';
const APP = 700;
const MACHINE = { id: 'machine-1', name: 'Desk' };
const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SHA256 = { name: 'ECDSA', hash: 'SHA-256' } as const;
const message: MacosOwnerPhoneQuestion = {
  key: 'request-1',
  reason: 'send a message to Example Person',
  details: [{ label: 'Text', value: 'See you at nine' }],
  content: { to: 'person-1', text: 'See you at nine', files: [] },
};
const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const signedBytes = (challenge: string) =>
  Buffer.concat([
    Buffer.from(`${OWNER_PHONE_SIGNED_AS}\0`),
    Buffer.from(challenge, 'base64'),
  ]);

/** A phone with a key of its own. */
async function phoneWithKey() {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(P256, false, [
    'sign',
    'verify',
  ]);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
  const keyId = new Bun.CryptoHasher('sha256').update(raw).digest('hex');
  return {
    keyId,
    publicKey,
    async sign({ ask, challenge }: { ask: string; challenge: string }) {
      const signature = await crypto.subtle.sign(
        SHA256,
        privateKey,
        signedBytes(challenge),
      );
      return { ask, keyId, signature: Buffer.from(signature).toString('base64') };
    },
  };
}

/** A service with its app, and the list of phones the app knows. */
async function running(options: Partial<MacosOwnerAsksOptions> = {}, runs = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-phone-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const bundlePath = join(root, 'Messages.app');
  const executable = join(bundlePath, 'Contents', 'MacOS', 'Messages');
  mkdirSync(join(bundlePath, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(
    join(bundlePath, 'Contents', 'Info.plist'),
    `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${BUNDLE}</string><key>CFBundleExecutable</key><string>Messages</string><key>CFBundleShortVersionString</key><string>1.0.0</string></dict></plist>`,
  );
  const mac = createTestMac();
  const start = () =>
    mac.processes.set(APP, {
      command: executable,
      signature: { identifier: BUNDLE, team: TEAM, runtime: true },
    });
  if (runs) start();
  let opened = 0;
  const owner = createMacosOwnerAsks({
    app: {
      bundlePath,
      bundleIdentifier: BUNDLE,
      runner: {
        async runCommand(tool, args, given) {
          if (tool !== '/usr/bin/open') return mac.runner.runCommand(tool, args, given);
          opened += 1;
          start();
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    },
    teamIdentifier: TEAM,
    ...options,
    phone: { programName: 'Messages', machine: MACHINE },
  });
  cleanups.push(() => owner.close());
  const peer: UnixPeer = {
    pid: APP,
    uid: 501,
    pidVersion: null,
    executable,
    name: 'Messages',
  };
  const phones = new Map<string, CryptoKey>();
  const seen: MacosOwnerPhoneCheck[] = [];
  const questions: string[] = [];

  /** What the app does: it takes the key from its list every time. */
  async function isGood({ challenge, keyId, signature }: MacosOwnerPhoneCheck) {
    const key = phones.get(keyId);
    if (!key) return false;
    const bytes = Buffer.from(signature, 'base64');
    return crypto.subtle.verify(SHA256, key, bytes, signedBytes(challenge));
  }
  async function listen(answers: 'by-signature' | 'failed' | 'never' = 'by-signature') {
    const items = await owner.asks(peer);
    void (async () => {
      for await (const item of items) {
        const { ask, phone } = item.kind === 'snapshot' ? item.state : item.change;
        if (ask) questions.push(ask.id);
        if (!phone || seen.some(({ id }) => id === phone.id)) continue;
        seen.push(phone);
        if (answers === 'never') continue;
        const good = answers === 'failed' ? 'failed' : (await isGood(phone)) || 'bad';
        const answer =
          good === 'failed' ? 'failed' : good === true ? 'confirmed' : 'declined';
        await owner.answer(peer, { id: phone.id, answer });
      }
    })();
  }
  const mine = await phoneWithKey();
  phones.set(mine.keyId, mine.publicKey);
  return { owner, peer, phones, mine, seen, questions, listen, opened: () => opened };
}

const until = async (is: () => boolean) => {
  while (!is()) await Bun.sleep(1);
};

describe('the owner answers from a phone', () => {
  test('a phone the owner allowed confirms exactly one action', async () => {
    const { owner, mine, listen } = await running();
    await listen();
    const given = owner.phone.challenge(message);
    const proof = await mine.sign(given);
    expect(await owner.phone.confirm(message, proof)).toBe('confirmed');
    expect(await owner.phone.confirm(message, proof)).toBe('expired');
    // The same thing once more is a new question, and only its last challenge counts.
    const older = await mine.sign(owner.phone.challenge(message));
    const newer = await mine.sign(owner.phone.challenge(message));
    expect(await owner.phone.confirm(message, older)).toBe('expired');
    expect(await owner.phone.confirm(message, newer)).toBe('confirmed');
  });

  test('the phone gets the words, the program, the machine and the time in the bytes it signs', async () => {
    const { owner } = await running();
    const { ask, challenge, expiresAt } = owner.phone.challenge(message);
    const said = OwnerChallengeSchema.parse(
      JSON.parse(Buffer.from(challenge, 'base64').toString()),
    );
    expect(said).toEqual({
      v: 1,
      purpose: 'allow',
      program: { id: BUNDLE, name: 'Messages' },
      machine: MACHINE,
      ask,
      nonce: expect.any(String),
      reason: 'send a message to Example Person',
      details: [{ label: 'Text', value: 'See you at nine' }],
      content: expect.stringMatching(/^[0-9a-f]{64}$/),
      expiresAt,
    });
    const left = Date.parse(expiresAt) - Date.now();
    expect(left).toBeGreaterThan(110_000);
    expect(left).toBeLessThanOrEqual(120_000);
    const next = owner.phone.challenge({ ...message, key: 'request-2' });
    expect(next.challenge).not.toBe(challenge);
  });

  test('a foreign phone, a removed one and a touched signature are refused', async () => {
    const { owner, mine, phones, listen } = await running();
    await listen();
    const stranger = await phoneWithKey();
    const given = owner.phone.challenge(message);
    expect(await owner.phone.confirm(message, await stranger.sign(given))).toBe(
      'refused',
    );
    // A stranger that names the key of the owner.
    const borrowed = { ...(await stranger.sign(given)), keyId: mine.keyId };
    expect(await owner.phone.confirm(message, borrowed)).toBe('refused');
    // Two wrong ones do not take the question away from the owner.
    const proof = await mine.sign(given);
    phones.delete(mine.keyId);
    expect(await owner.phone.confirm(message, proof)).toBe('refused');
    // The third one does, also for a phone that is allowed again.
    phones.set(mine.keyId, mine.publicKey);
    expect(await owner.phone.confirm(message, proof)).toBe('expired');
  });

  test('a signature for another question or another program allows nothing here', async () => {
    const { owner, mine, listen } = await running();
    await listen();
    const other = { ...message, key: 'request-2', reason: 'delete the chat' };
    const small = owner.phone.challenge(message);
    const big = owner.phone.challenge(other);
    const proof = await mine.sign(small);
    expect(await owner.phone.confirm(other, proof)).toBe('expired');
    expect(await owner.phone.confirm(other, { ...proof, ask: big.ask })).toBe('refused');
    expect(await owner.phone.confirm(message, proof)).toBe('confirmed');
  });

  test('what would be carried out has changed since the phone showed it', async () => {
    const changes: Partial<MacosOwnerPhoneQuestion>[] = [
      { content: { to: 'person-2', text: 'See you at nine', files: [] } },
      { reason: 'send a message to Another Person' },
      { details: [{ label: 'Text', value: 'See you at ten' }] },
      { details: [] },
    ];
    const { owner, mine, seen, listen } = await running();
    await listen();
    for (const change of changes) {
      const proof = await mine.sign(owner.phone.challenge(message));
      expect(await owner.phone.confirm({ ...message, ...change }, proof)).toBe('changed');
      // The old words do not bring it back.
      expect(await owner.phone.confirm(message, proof)).toBe('expired');
    }
    expect(seen).toEqual([]);
  });

  test('a signature that comes too late allows nothing, also when it is late in the app', async () => {
    const { owner, peer, mine, seen, listen } = await running({ answerMs: 60 });
    await listen('never');
    const early = await mine.sign(owner.phone.challenge(message));
    const decision = owner.phone.confirm(message, early);
    await until(() => seen.length === 1);
    await Bun.sleep(80);
    await owner.answer(peer, { id: seen[0]?.id ?? '', answer: 'confirmed' });
    expect(await decision).toBe('expired');
    const late = await mine.sign(owner.phone.challenge(message));
    await Bun.sleep(80);
    expect(await owner.phone.confirm(message, late)).toBe('expired');
  });

  test('the first answer counts: at the Mac, on the phone, or a no elsewhere', async () => {
    const { owner, peer, mine, questions, listen } = await running();
    await listen();
    for (const said of ['confirmed', 'declined'] as const) {
      questions.length = 0;
      const proof = await mine.sign(owner.phone.challenge(message));
      const atMac = owner.ask(message);
      await until(() => questions.length > 0);
      await owner.answer(peer, { id: questions[0] ?? '', answer: said });
      expect(await atMac).toBe(said);
      expect(await owner.phone.confirm(message, proof)).toBe('expired');
    }
    const proof = await mine.sign(owner.phone.challenge(message));
    const atMac = owner.ask(message);
    expect(await owner.phone.confirm(message, proof)).toBe('confirmed');
    expect(await atMac).toBe('withdrawn');
    const refused = await mine.sign(owner.phone.challenge(message));
    owner.phone.end(message.key);
    expect(await owner.phone.confirm(message, refused)).toBe('expired');
  });

  test('a no while the app checks the signature wins', async () => {
    const { owner, peer, mine, seen, listen } = await running();
    await listen('never');
    const proof = await mine.sign(owner.phone.challenge(message));
    const decision = owner.phone.confirm(message, proof);
    await until(() => seen.length === 1);
    expect(await owner.phone.confirm(message, proof)).toBe('already-asked');
    owner.phone.end(message.key);
    await owner.answer(peer, { id: seen[0]?.id ?? '', answer: 'confirmed' });
    expect(await decision).toBe('withdrawn');
  });

  test('a caller that leaves takes the check along, and the phone may try again', async () => {
    const { owner, peer, mine, seen, listen } = await running();
    await listen('never');
    const proof = await mine.sign(owner.phone.challenge(message));
    const caller = new AbortController();
    const left = owner.phone.confirm(message, proof, { signal: caller.signal });
    await until(() => seen.length === 1);
    caller.abort();
    expect(await left).toBe('withdrawn');
    const again = owner.phone.confirm(message, proof);
    await until(() => seen.length === 2);
    // The answer to the check that was left is for nobody.
    await owner.answer(peer, { id: seen[0]?.id ?? '', answer: 'confirmed' });
    await owner.answer(peer, { id: seen[1]?.id ?? '', answer: 'confirmed' });
    expect(await again).toBe('confirmed');
  });

  test('an app that cannot read its list says so, and nobody is refused for it', async () => {
    const { owner, mine, listen } = await running();
    await listen('failed');
    const proof = await mine.sign(owner.phone.challenge(message));
    for (let time = 0; time < 4; time += 1)
      await expect(owner.phone.confirm(message, proof)).rejects.toMatchObject({
        code: 'OWNER_NOT_ASKED',
      });
  });

  test('a closed app is opened while the person still reads', async () => {
    const { owner, mine, listen, opened } = await running({}, false);
    const given = owner.phone.challenge(message);
    await until(() => opened() === 1);
    await listen();
    expect(await owner.phone.confirm(message, await mine.sign(given))).toBe('confirmed');
    expect(opened()).toBe(1);
  });

  test('an app that never listens is named, and the service that stops allows nothing', async () => {
    const silent = await running({ startMs: 20 });
    const proof = await silent.mine.sign(silent.owner.phone.challenge(message));
    await expect(silent.owner.phone.confirm(message, proof)).rejects.toMatchObject({
      code: 'OWNER_APP_SILENT',
    });
    const { owner, mine, seen, listen } = await running();
    await listen('never');
    const decision = owner.phone.confirm(
      message,
      await mine.sign(owner.phone.challenge(message)),
    );
    await until(() => seen.length === 1);
    owner.close();
    expect(await decision).toBe('withdrawn');
  });

  test('a service without the option has nothing a phone could answer', async () => {
    const { owner } = await running();
    const plain = createMacosOwnerAsks({
      app: { bundlePath: '/Applications/Messages.app', bundleIdentifier: BUNDLE },
      teamIdentifier: TEAM,
    });
    cleanups.push(() => plain.close());
    expect([plain.phone, typeof owner.phone.confirm]).toEqual([undefined, 'function']);
    const proof: MacosOwnerProof = { ask: crypto.randomUUID(), keyId: '', signature: '' };
    expect(await owner.phone.confirm(message, proof)).toBe('expired');
  });
});
