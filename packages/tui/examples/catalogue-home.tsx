/** The README's catalogue home screen (importing the source instead of the package), kept compiling: `bun examples/catalogue-home.tsx`. */
import { useTerminalDimensions } from '@opentui/react';
import { useReducer } from 'react';
import { createTerminalList, reduceTerminalList, terminalLabelsEn } from '../src/core';
import {
  runTerminalApp,
  TerminalAppShell,
  TerminalList,
  terminalListKeymap,
} from '../src/widgets';

function Home() {
  const { width, height } = useTerminalDimensions();
  const [list, dispatch] = useReducer(reduceTerminalList, undefined, () =>
    createTerminalList({
      sections: [{ id: 'methods', title: 'Methods' }],
      items: [
        {
          key: 'search',
          title: 'Search all methods',
          description: 'Find a method by name and description',
        },
        {
          key: 'docs_read',
          title: 'docs_read',
          section: 'methods',
          meta: 'content',
        },
      ],
    }),
  );
  return (
    <TerminalAppShell
      breadcrumbs={['Catalogue', 'Home']}
      status={[[{ text: 'Catalogue loaded' }, { text: '42 methods' }]]}
      bindings={terminalListKeymap(terminalLabelsEn, { searchable: true })}
      width={width}
      height={height}
    >
      <TerminalList
        state={list}
        onAction={dispatch}
        searchable
        width={width}
        height={height - 4}
      />
    </TerminalAppShell>
  );
}

await runTerminalApp(<Home />);
