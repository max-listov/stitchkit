import { createAppClient } from '@app/sdk';

/**
 * Another product, as the compiler sees it: `sdk:pack` checks this file in an empty project against
 * the archive. Call here what others rely on.
 */
// unused-export: only `sdk:pack` compiles this file, in a project of its own.
export async function probe() {
  const app = createAppClient({ name: 'probe', policy: { control: true } });
  const { switches } = await app.service.list();
  const desk: boolean | undefined = switches.desk;
  const sent = await app.set({ name: 'desk', on: !desk });
  const name = sent.state === 'answered' ? sent.answer.name : sent.requestId;
  const live = app.follow();
  live.subscribe(() => console.log(live.getSnapshot().state?.switches[name]));
  live.close();
  await app.close();
}
