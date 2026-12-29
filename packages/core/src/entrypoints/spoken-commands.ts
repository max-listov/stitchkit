/**
 * `stitchkit/spoken-commands` — what a product can be asked for by voice, declared next to the function
 * that does it. A product gives its list and runs a chosen command; an assistant reads the list, picks
 * the command and calls. The list follows what is there now: devices, rooms, contacts. No model is
 * called here. Both halves load in a browser too; brings `zod`. → ADR 0420.
 */
export {
  type CheckedSpokenSlots,
  type SpokenCall,
  type SpokenCommand,
  type SpokenCommandConfig,
  type SpokenNamed,
  spokenCommand,
} from '../spoken-commands/command';
export {
  createSpokenCommandsContract,
  type SpokenCommandsEndpoints,
  spokenErrors,
} from '../spoken-commands/contract';
export {
  type SpokenAnswer,
  type SpokenCommandManifest,
  type SpokenManifest,
  SpokenManifestSchema,
  type SpokenOption,
  type SpokenRange,
  type SpokenRevision,
  type SpokenRunInput,
  type SpokenSlotManifest,
} from '../spoken-commands/manifest';
export {
  createSpokenCommands,
  type SpokenCommands,
  type SpokenCommandsConfig,
} from '../spoken-commands/service';
export {
  type NamedOption,
  type NumberOfSlot,
  type NumberSlot,
  type OneOfSlot,
  type OneSlot,
  type SlotBase,
  type SlotValue,
  type SpokenDependentSlotConfig,
  type SpokenSlot,
  type SpokenSlotConfig,
  spokenSlot,
  type WordsSlot,
} from '../spoken-commands/slots';
