import type {
  ClientConfig,
  ClientFetch,
  HttpClientConfig,
  SessionOperation,
} from 'stitchkit';
import type {
  ActivityProjection,
  ApplicationConfig,
  ManagedResource,
  ManagedResourcePublished,
} from 'stitchkit/application';
import type { ContractDef } from 'stitchkit/contract';
import type {
  SafeFetch as NodeSafeFetch,
  NodeServerConfig,
  NodeServerHandle,
} from 'stitchkit/node';
import type {
  ManagedSubprocessActivityStage,
  ManagedSubprocessHandle,
  ManagedSubprocessResource,
  ManagedSubprocessResourceConfig,
  ManagedSubprocessSnapshot,
  managedSubprocessResource,
} from 'stitchkit/process';
import type {
  SafeFetch,
  SafeFetchError,
  SafeFetchOptions,
  UnixClientTransport,
} from 'stitchkit/server';
import type { TelegramBotApiCall, TelegramBotApiFile } from 'stitchkit/telegram';

type Assert<T extends true> = T;
type FetchInput = Parameters<ClientFetch>[0];
type ClientCredentials = NonNullable<ClientConfig['credentials']>;
type HttpCredentials = NonNullable<HttpClientConfig['credentials']>;
type HeaderInput = NonNullable<
  ReturnType<NonNullable<Parameters<SessionOperation<unknown>['bindFetch']>[1]>>
>;
type DefaultActivityField = NonNullable<ManagedSubprocessResourceConfig['activity']>;
type CustomActivityConfig = ManagedSubprocessResourceConfig<'boot' | 'live' | 'retry'>;
type CustomActivityField = NonNullable<CustomActivityConfig['activity']>;

type PublicDeclarationControls = [
  Assert<SafeFetch extends ClientFetch ? true : false>,
  Assert<NodeSafeFetch extends ClientFetch ? true : false>,
  Assert<ManagedSubprocessResource extends ManagedResource ? true : false>,
  Assert<
    ManagedResourcePublished<ManagedSubprocessResource> extends ManagedSubprocessHandle
      ? true
      : false
  >,
  Assert<
    ManagedSubprocessHandle extends ManagedResourcePublished<ManagedSubprocessResource>
      ? true
      : false
  >,
  Assert<
    ActivityProjection<ManagedSubprocessActivityStage> extends DefaultActivityField
      ? true
      : false
  >,
  Assert<
    ActivityProjection<
      ManagedSubprocessActivityStage | 'extra'
    > extends DefaultActivityField
      ? true
      : false
  >,
  Assert<
    {
      projection: ActivityProjection<'boot' | 'live' | 'retry'>;
      stages: { starting: 'boot'; running: 'live'; restarting: 'retry' };
    } extends CustomActivityField
      ? true
      : false
  >,
  Assert<
    {
      projection: ActivityProjection<'boot' | 'live' | 'retry'>;
    } extends CustomActivityField
      ? false
      : true
  >,
  Assert<
    typeof managedSubprocessResource extends (...args: never) => ManagedSubprocessResource
      ? true
      : false
  >,
  Assert<string extends FetchInput ? true : false>,
  Assert<Request extends FetchInput ? true : false>,
  Assert<URL extends FetchInput ? true : false>,
  Assert<number extends FetchInput ? false : true>,
  Assert<ReturnType<ClientFetch> extends Promise<Response> ? true : false>,
  Assert<'include' extends ClientCredentials ? true : false>,
  Assert<'always' extends ClientCredentials ? false : true>,
  Assert<'same-origin' extends HttpCredentials ? true : false>,
  Assert<'always' extends HttpCredentials ? false : true>,
  Assert<Record<string, string> extends HeaderInput ? true : false>,
  Assert<number extends HeaderInput ? false : true>,
  Assert<Blob extends TelegramBotApiFile ? true : false>,
  Assert<
    {
      readonly bytes: Uint8Array;
      readonly filename: string;
      readonly contentType?: string;
    } extends TelegramBotApiFile
      ? true
      : false
  >,
  Assert<
    NonNullable<TelegramBotApiCall['files']> extends Readonly<
      Record<string, TelegramBotApiFile>
    >
      ? true
      : false
  >,
];

declare const declarations: [
  UnixClientTransport,
  SafeFetch,
  SafeFetchOptions,
  SafeFetchError,
  ManagedSubprocessResource,
  ManagedSubprocessResourceConfig,
  ManagedSubprocessHandle,
  ManagedSubprocessSnapshot,
  TelegramBotApiCall,
  TelegramBotApiFile,
  ClientConfig,
  HttpClientConfig,
  ApplicationConfig,
  ContractDef,
  NodeServerConfig,
  NodeServerHandle,
  PublicDeclarationControls,
];
void declarations;
