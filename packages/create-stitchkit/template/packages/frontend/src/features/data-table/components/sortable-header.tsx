'use client';

import { IconChevronDown, IconChevronUp, IconSelector } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui';

interface SortableHeaderProps {
  column: {
    getIsSorted: () => false | 'asc' | 'desc';
    toggleSorting: (desc: boolean) => void;
  };
  children: ReactNode;
}

export function SortableHeader({ column, children }: SortableHeaderProps) {
  const sorted = column.getIsSorted();

  const Icon =
    sorted === 'asc' ? IconChevronUp : sorted === 'desc' ? IconChevronDown : IconSelector;

  return (
    <Button
      type='button'
      variant='ghost'
      className='h-auto gap-1 whitespace-nowrap p-0 hover:bg-transparent hover:text-foreground'
      onClick={() => {
        const currentSorted = column.getIsSorted();
        column.toggleSorting(currentSorted === 'asc');
      }}
    >
      {children}
      <Icon size={14} className={sorted ? undefined : 'opacity-40'} />
    </Button>
  );
}
