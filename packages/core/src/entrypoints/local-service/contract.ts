/**
 * What a local service and its programs say about access: where and what can be allowed, the
 * schemas of rights and requests, and the refusals.
 *
 * `stitchkit/local-service` opens a database and starts processes, and a contract is read by
 * clients too. Everything here is Zod and the contract DSL.
 */
export {
  type AccessAbilities,
  type AccessAbility,
  type AccessAction,
  type AccessConfig,
  type AccessDeclaration,
  type AccessErrorCode,
  type AccessGrant,
  type AccessGrantView,
  type AccessNeed,
  type AccessRequest,
  type AccessRequestState,
  type AccessState,
  type AccessTerm,
  type AccessWant,
  accessErrors,
  defineAccess,
} from '../../local-service/access-declaration';
