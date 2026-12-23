/**
 * Compile-time contract of `createScopedImplement`.
 *
 * `bun test` does NOT pick this file up (its name carries no `.test.`
 * segment) — it is checked by `bun run check` (`tsc --noEmit`, tsconfig
 * `include: ["src", "tests"]`). So it asserts with types only; a runtime
 * `expect()` here would never execute.
 */
import { z } from 'zod';
import { createContractFactory, defineContract } from '../src/entrypoints/contract';
import {
  type AuthScopes,
  composeAuthHooks,
  createAuthHook,
  createScopedImplement,
  createScopedImplementRegistry,
  type RuleScopes,
} from '../src/entrypoints/server';

const implementFor = createScopedImplement<{
  public: object;
  user: { userId: string };
  admin: { userId: string; isAdmin: boolean };
}>();

const output = z.object({ ok: z.boolean() });

const posts = defineContract(
  { prefix: 'posts', scope: 'user' },
  {
    list: { method: 'GET', path: '/', desc: 'List', output },
    purge: { method: 'DELETE', path: '/all', desc: 'Purge', scope: 'admin', output },
    ping: { method: 'GET', path: '/ping', desc: 'Ping', scope: 'public', output },
  },
);

// One contract, three effective scopes → three different context types.
implementFor(posts, {
  // Group scope `user`: its declared field is typed exactly.
  list: (ctx) => {
    const userId: string = ctx.userId;
    return { ok: userId.length > 0 };
  },
  // Endpoint override `admin`: the admin-only field is typed here and only here.
  purge: (ctx) => {
    const isAdmin: boolean = ctx.isAdmin;
    return { ok: isAdmin };
  },
  ping: (ctx) => {
    // `public` declares no fields. `RuntimeContext` keeps its index signature
    // (transports write through it), so a foreign field is `unknown` rather than
    // a compile error on access — but it can no longer masquerade as a string.
    // @ts-expect-error — `ctx.userId` is `unknown` under the `public` scope.
    const userId: string = ctx.userId;
    return { ok: Boolean(userId) };
  },
});

const admin: { userId: string; isAdmin: boolean } = { userId: 'u', isAdmin: true };
// The admin field is NOT typed on a `user`-scoped endpoint.
implementFor(posts, {
  // @ts-expect-error — `ctx.isAdmin` is `unknown` under the `user` scope.
  list: (ctx): { ok: boolean } => ({ ok: ctx.isAdmin }),
  purge: () => ({ ok: admin.isAdmin }),
  ping: () => ({ ok: true }),
});

const undeclared = defineContract(
  { prefix: 'ops', scope: 'user' },
  { run: { method: 'POST', path: '/run', desc: 'Run', scope: 'manager', output } },
);

implementFor(undeclared, {
  // @ts-expect-error — scope "manager" is not a key of the scope map; the error
  // lands on this endpoint and names the offending scope.
  run: () => ({ ok: true }),
});

// An endpoint hoisted out of the literal widens `scope` to `string`, which is
// not a key of the map either. Documented boundary of `const` inference, pinned
// here so the guide and the compiler cannot drift apart.
const hoisted = {
  method: 'POST' as const,
  path: '/hoisted',
  desc: 'Hoisted',
  scope: 'admin',
  output,
};

const widened = defineContract({ prefix: 'hoisted', scope: 'user' }, { hoisted });
implementFor(widened, {
  // @ts-expect-error — `scope` widened to `string`, which is not a key of the
  // scope map. Writing the endpoint inline keeps the literal and this compiles.
  hoisted: () => ({ ok: true }),
});

// A contract whose group scope is outside the map is rejected on the contract,
// not on each handler.
const foreign = defineContract(
  { prefix: 'foreign', scope: 'partner' },
  { read: { method: 'GET', path: '/', desc: 'Read', output } },
);

// @ts-expect-error — group scope "partner" is not a key of the scope map.
implementFor(foreign, { read: () => ({ ok: true }) });

// ─── createContractFactory: the per-endpoint scope joins the vocabulary ───

const { defineContract: scopedDefine } = createContractFactory<
  'public' | 'user' | 'admin'
>();

scopedDefine(
  { prefix: 'valid', scope: 'user' },
  {
    read: { method: 'GET', path: '/', desc: 'Read', output },
    drop: { method: 'DELETE', path: '/', desc: 'Drop', scope: 'admin', output },
  },
);

scopedDefine(
  { prefix: 'typo', scope: 'user' },
  {
    // @ts-expect-error — "admn" is not a member of the factory's scope union.
    drop: { method: 'DELETE', path: '/', desc: 'Drop', scope: 'admn', output },
  },
);

const { defineContract: explicitDefine } = createContractFactory<
  'public' | 'admin'
>().configure({
  toolExposure: { default: ['HTTP'] },
});

explicitDefine(
  { prefix: 'explicit-typo', scope: 'public' },
  {
    // @ts-expect-error — the explicit-exposure factory holds the same union.
    drop: { method: 'DELETE', path: '/', desc: 'Drop', scope: 'user', output },
  },
);

// ─── Registry form ───────────────────────────────────────────────────────────

const implementAll = createScopedImplementRegistry<{
  public: object;
  user: { userId: string };
  admin: { userId: string; isAdmin: boolean };
}>();

const registry = { posts };

implementAll(registry, {
  posts: {
    list: (ctx) => ({ ok: ctx.userId.length > 0 }),
    purge: (ctx) => ({ ok: ctx.isAdmin }),
    ping: () => ({ ok: true }),
  },
});

implementAll(registry, {
  posts: {
    // @ts-expect-error — `isAdmin` belongs to the `admin` scope; `list` runs
    // under the contract's `user` scope, so it is `unknown` here.
    list: (ctx): { ok: boolean } => ({ ok: ctx.isAdmin }),
    purge: () => ({ ok: true }),
    ping: () => ({ ok: true }),
  },
});

// @ts-expect-error — a registry key without handlers is still rejected.
implementAll(registry, {});

// ─── Scoped streaming multipart ──────────────────────────────────────────────

const mediaOutput = z.object({ stored: z.string(), by: z.string() });
const media = defineContract(
  { prefix: 'media', scope: 'user' },
  {
    upload: {
      method: 'POST',
      path: '/',
      desc: 'Stream media',
      scope: 'admin',
      output: mediaOutput,
      multipart: { delivery: 'stream' as const, files: { file: {} } },
    },
  },
);

const receivers = {
  file: async ({ stream }: { stream: ReadableStream<Uint8Array> }) => ({
    value: await new Response(stream).text(),
    cleanup: () => undefined,
  }),
};

implementFor.stream('admin', media.endpoints.upload, {
  files: receivers,
  // The admin scope's fields are typed inside a streaming handler.
  handler: ({ files, userId, isAdmin }) => ({
    stored: isAdmin ? files.file : '',
    by: userId,
  }),
});

implementFor.stream(
  // @ts-expect-error — the endpoint declares `scope: 'admin'`; no other scope
  // may be claimed for it.
  'user',
  media.endpoints.upload,
  { files: receivers, handler: ({ files }) => ({ stored: files.file, by: '' }) },
);

// `HeadEndpointDef` declares its own `scope` outside `EndpointDefBase`. The
// factory constraint is structural, so it covers HEAD without a second rule.
scopedDefine(
  { prefix: 'head-typo', scope: 'public' },
  {
    // @ts-expect-error — "admn" is not a member of the factory's scope union.
    probe: { method: 'HEAD', path: '/probe', desc: 'Probe', scope: 'admn' },
  },
);

// ─── Regression: an endpoint with params/input must not collapse the context ──
// `HandlerContext` defaults `params`/`input` to `undefined`; intersecting that
// with an endpoint's inferred shapes reduces the whole context to `never`, and
// every assertion above would still pass because `never` is assignable to
// everything. This case is the one that catches it.

const detailed = defineContract(
  { prefix: 'detailed', scope: 'user' },
  {
    get: {
      method: 'GET',
      path: '/:id',
      desc: 'Get one',
      params: z.object({ id: z.string() }),
      output,
    },
    search: {
      method: 'POST',
      path: '/search',
      desc: 'Search',
      input: z.object({ q: z.string() }),
      scope: 'admin',
      output,
    },
  },
);

implementFor(detailed, {
  get: (ctx) => {
    const id: string = ctx.params.id;
    const userId: string = ctx.userId;
    return { ok: id === userId };
  },
  search: (ctx) => {
    const q: string = ctx.input.q;
    const isAdmin: boolean = ctx.isAdmin;
    return { ok: isAdmin && q.length > 0 };
  },
});

// ─── An optionally-declared scope resolves to BOTH scopes, never silently to
// the group scope: at runtime the endpoint may or may not carry it.

const debugScope = Math.random() > 0.5;
const conditional = defineContract(
  { prefix: 'conditional', scope: 'user' },
  {
    read: {
      method: 'GET',
      path: '/',
      desc: 'Read',
      output,
      ...(debugScope ? { scope: 'public' as const } : {}),
    },
  },
);

implementFor(conditional, {
  read: (ctx): { ok: boolean } => {
    // Effective scope is `'public' | 'user'`; only one of them guarantees
    // `userId`, so it stays `unknown` instead of being typed off the group scope.
    // @ts-expect-error — `unknown` is not assignable to `string`.
    const userId: string = ctx.userId;
    return { ok: Boolean(userId) };
  },
});

// ─── .stream refuses an endpoint that does not declare its own scope ──────────

const inherited = defineContract(
  { prefix: 'inherited', scope: 'admin' },
  {
    upload: {
      method: 'POST',
      path: '/',
      desc: 'Stream',
      output: mediaOutput,
      multipart: { delivery: 'stream' as const, files: { file: {} } },
    },
  },
);

implementFor.stream(
  // @ts-expect-error — the endpoint declares no scope of its own, so its
  // effective scope comes from the contract and cannot be verified here.
  'admin',
  inherited.endpoints.upload,
  { files: receivers, handler: () => ({ stored: '', by: '' }) },
);

// ─── .stream refuses a scope that is not in the map ───────────────────────────

const foreignStream = defineContract(
  { prefix: 'foreign-stream', scope: 'admin' },
  {
    upload: {
      method: 'POST',
      path: '/',
      desc: 'Stream',
      scope: 'manager',
      output: mediaOutput,
      multipart: { delivery: 'stream' as const, files: { file: {} } },
    },
  },
);

implementFor.stream(
  // @ts-expect-error — scope "manager" is not declared in the scope map.
  'manager',
  foreignStream.endpoints.upload,
  { files: receivers, handler: () => ({ stored: '', by: '' }) },
);

// ─── The registry holds the group scope to the same map as the single form ────

const partner = defineContract(
  { prefix: 'partner', scope: 'partner' },
  { read: { method: 'GET', path: '/', desc: 'Read', scope: 'user', output } },
);

implementAll(
  // @ts-expect-error — group scope "partner" is not a key of the scope map,
  // exactly as `createScopedImplement(partner, …)` would report.
  { partner },
  { partner: { read: () => ({ ok: true }) } },
);

// ─── The scope map derived from the auth hook — one source of truth ──────────

interface AuthedUser {
  id: string;
  admin: boolean;
}

const derivedHook = createAuthHook({
  resolve: async (): Promise<AuthedUser | null> => null,
  rules: {
    public: { rule: 'public', inject: (user) => ({ userId: user.id }) },
    user: { rule: 'authenticated', inject: (user) => ({ userId: user.id }) },
    admin: {
      rule: (user) => user.admin,
      inject: (user) => ({ userId: user.id, isAdmin: user.admin }),
    },
  },
});

const implementDerived = createScopedImplement<AuthScopes<typeof derivedHook>>();

const derivedPosts = defineContract(
  { prefix: 'derived-posts', scope: 'user' },
  {
    list: { method: 'GET', path: '/', desc: 'List', output },
    purge: { method: 'DELETE', path: '/all', desc: 'Purge', scope: 'admin', output },
    ping: { method: 'GET', path: '/ping', desc: 'Ping', scope: 'public', output },
  },
);

implementDerived(derivedPosts, {
  // The `user` rule's inject returns { userId: string } — typed exactly here.
  list: (ctx) => {
    const userId: string = ctx.userId;
    return { ok: userId.length > 0 };
  },
  // The `admin` rule's contribution is typed only under the admin scope.
  purge: (ctx) => {
    const isAdmin: boolean = ctx.isAdmin;
    return { ok: isAdmin };
  },
  // A `public` rule injects for a logged-in caller but admits the anonymous —
  // so its fields are OPTIONAL, not absent and not falsely guaranteed.
  ping: (ctx) => {
    const maybeUser: string | undefined = ctx.userId;
    // @ts-expect-error — `userId` is optional under `public`; it is not `string`.
    const definitelyUser: string = ctx.userId;
    return { ok: Boolean(maybeUser) || Boolean(definitelyUser) };
  },
});

// A scope with no rule in the hook is not a key of the derived map.
const derivedForeign = defineContract(
  { prefix: 'derived-foreign', scope: 'user' },
  { run: { method: 'POST', path: '/run', desc: 'Run', scope: 'manager', output } },
);

implementDerived(derivedForeign, {
  // @ts-expect-error — the hook declares no `manager` rule, so the derived map
  // has no such scope.
  run: () => ({ ok: true }),
});

// ─── Rule-derivation edges pinned after review ───────────────────────────────

const flag = Math.random() > 0.5;
const unionHook = createAuthHook({
  resolve: async (): Promise<AuthedUser | null> => null,
  rules: {
    mixed: {
      // The type admits 'public', so at runtime the inject may be skipped for
      // an anonymous caller — the derived fields MUST be optional.
      rule: flag ? ('public' as const) : ('authenticated' as const),
      inject: (user) => ({ userId: user.id }),
    },
  },
});

const implementUnion = createScopedImplement<AuthScopes<typeof unionHook>>();
const unionContract = defineContract(
  { prefix: 'union', scope: 'mixed' },
  { read: { method: 'GET', path: '/', desc: 'Read', output } },
);

implementUnion(unionContract, {
  read: (ctx): { ok: boolean } => {
    const maybe: string | undefined = ctx.userId;
    // @ts-expect-error — a union rule containing 'public' cannot guarantee the field.
    const definitely: string = ctx.userId;
    return { ok: Boolean(maybe) || Boolean(definitely) };
  },
});

createAuthHook({
  resolve: async (): Promise<AuthedUser | null> => null,
  rules: {
    // @ts-expect-error — an async inject would merge a Promise, not fields.
    user: { rule: 'authenticated', inject: async (user) => ({ userId: user.id }) },
  },
});

// ─── Async rule-return contributions ────────────────────────────────────────

const asyncContributionHook = createAuthHook({
  resolve: async (): Promise<AuthedUser | null> => null,
  rules: {
    guaranteed: {
      inject: (user) => ({ userId: user.id, role: 'viewer' }),
      rule: async (): Promise<false | { resourceId: string; role: 'owner' }> => ({
        resourceId: 'r1',
        role: 'owner',
      }),
    },
    mixed: (): true | { resourceId: string } => (flag ? true : { resourceId: 'r1' }),
    variants: (): { resourceId: string; ownerId: string } | { resourceId: string } =>
      flag ? { resourceId: 'r1', ownerId: 'u1' } : { resourceId: 'r1' },
  },
});

type AsyncContributionScopes = AuthScopes<typeof asyncContributionHook>;
type DirectMixedScope = RuleScopes<{
  mixed: () => true | { resourceId: string };
}>['mixed'];
const directMixed: DirectMixedScope = {};
const directMaybeMixed: string | undefined = directMixed.resourceId;

const guaranteedContribution: AsyncContributionScopes['guaranteed'] = {
  userId: 'u1',
  resourceId: 'r1',
  role: 'owner',
};
const guaranteedRole: 'owner' = guaranteedContribution.role;
const mixedContribution: AsyncContributionScopes['mixed'] = {};
const maybeMixedResource: string | undefined = mixedContribution.resourceId;
const variantContribution: AsyncContributionScopes['variants'] = { resourceId: 'r1' };
const maybeOwner: string | undefined = variantContribution.ownerId;
// @ts-expect-error — the true branch contributes no resourceId.
const requiredMixedResource: string = mixedContribution.resourceId;

void guaranteedRole;
void directMaybeMixed;
void maybeMixedResource;
void maybeOwner;
void requiredMixedResource;

// ─── Multiple auth domains compose without a manual scope-map intersection ──

const userDomainHook = createAuthHook({
  resolve: async (): Promise<AuthedUser | null> => null,
  rules: {
    user: (user) => ({ userId: user.id }),
    shared: (user) => ({ userId: user.id, actorKind: 'user' }),
  },
});
const tenantDomainHook = createAuthHook({
  resolve: async (): Promise<{ tenantId: string } | null> => null,
  rules: {
    tenant: (tenant) => ({ tenantId: tenant.tenantId }),
    shared: (tenant) => ({ tenantId: tenant.tenantId, actorKind: 1 }),
  },
});
const composedDomains = composeAuthHooks({ hooks: [userDomainHook, tenantDomainHook] });
const implementComposed = createScopedImplement<AuthScopes<typeof composedDomains>>();
const composedContract = defineContract(
  { prefix: 'composed', scope: 'shared' },
  {
    shared: { method: 'GET', path: '/', desc: 'Shared', output },
    user: { method: 'GET', path: '/user', desc: 'User', scope: 'user', output },
    tenant: { method: 'GET', path: '/tenant', desc: 'Tenant', scope: 'tenant', output },
  },
);

implementComposed(composedContract, {
  shared: (ctx) => {
    const userId: string = ctx.userId;
    const tenantId: string = ctx.tenantId;
    const actorKind: string | number = ctx.actorKind;
    return { ok: Boolean(userId && tenantId && actorKind) };
  },
  user: (ctx) => ({ ok: ctx.userId.length > 0 }),
  tenant: (ctx) => ({ ok: ctx.tenantId.length > 0 }),
});

// A colliding field stays a useful union instead of becoming `never` through
// a raw scope-map intersection. Runtime composition rejects two actual writes.
type SharedActorKind = AuthScopes<typeof composedDomains>['shared']['actorKind'];
const sharedActorKind: SharedActorKind = flag ? 'user' : 1;
void sharedActorKind;

// ─── declare: typed handlers without binding — the registry path ─────────────

const declaredPosts = implementFor.declare(posts)({
  list: (ctx) => {
    const userId: string = ctx.userId;
    return { ok: userId.length > 0 };
  },
  purge: (ctx) => ({ ok: ctx.isAdmin }),
  ping: () => ({ ok: true }),
});

// The declared object binds through the registry exactly like inline handlers.
implementAll({ posts }, { posts: declaredPosts });
// …and through the direct form too.
implementFor(posts, declaredPosts);

implementFor.declare(posts)({
  // @ts-expect-error — `isAdmin` belongs to `admin`; `list` runs under `user`.
  list: (ctx): { ok: boolean } => ({ ok: ctx.isAdmin }),
  purge: () => ({ ok: true }),
  ping: () => ({ ok: true }),
});

implementFor.declare(posts)({
  list: (ctx) => ({ ok: ctx.userId.length > 0 }),
  purge: () => ({ ok: true }),
  ping: () => ({ ok: true }),
  // @ts-expect-error — a handler for an endpoint the contract does not declare
  // fails at the declaration, not at the faraway registry bind.
  ghost: () => ({ ok: true }),
});

// @ts-expect-error — a missing handler is still an error at the declaration.
implementFor.declare(posts)({
  list: (ctx) => ({ ok: ctx.userId.length > 0 }),
  purge: () => ({ ok: true }),
});
