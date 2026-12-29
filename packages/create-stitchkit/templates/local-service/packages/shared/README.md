# @app/sdk

Look at the switches and turn them, through the service on the same machine.

```ts
import { createAppClient } from '@app/sdk';

const app = createAppClient({ name: 'wall-panel', policy: { control: true } });

const { switches } = await app.service.list();
const sent = await app.set({ name: 'desk', on: true });
if (sent.state === 'unknown') console.log('Look at the switches, do not send it again');
```

- `name` is what the owner reads. The first call gets the program a key and keeps it in a private file.
- `policy` is what the program wants to do. Looking is allowed at once. For more the owner is asked, and until then `set` is refused with the code `CONTROL_NOT_ALLOWED`.
- Nothing is opened before the first call. A call waits up to ten seconds for a service that is starting.
- `set` sends a command once. `answered` carries the answer. `unknown` means that it was sent and no answer came.
- `service` has every operation with its types.

## Follow the state

```ts
const live = app.follow();
await live.ready();
live.subscribe(() => console.log(live.getSnapshot()));
```

It opens the stream again after a restart of the service. `phase` is `live` only while the state is current.

## Test without the real service

`stateDirectory` names the folder of another copy: start one with `STATE_DIR` set to it.

`@app/sdk/contract` has the schemas alone, also for a page in a browser.
