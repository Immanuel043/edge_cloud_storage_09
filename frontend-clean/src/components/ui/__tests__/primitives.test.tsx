import React, { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../Tabs';
import { Tooltip } from '../Tooltip';
import { Textarea } from '../Textarea';
import { Checkbox } from '../Checkbox';
import { Drawer } from '../Drawer';
import { Skeleton } from '../Skeleton';
import { Radio, RadioGroup } from '../Radio';
import { ConfirmModal } from '../ConfirmModal';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '../Table';
import { Select } from '../Select';
import { Avatar } from '../Avatar';
import { Progress } from '../Progress';
import { EmptyState } from '../EmptyState';
import { Switch } from '../Switch';
import { Banner } from '../Banner';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../Card';
import { Badge } from '../Badge';
import { FormField } from '../FormField';

afterEach(() => vi.useRealTimers());

describe('Tabs', () => {
  const Demo = ({ variant }: { variant?: 'underline' | 'pill' }) => {
    const [v, setV] = React.useState('a');
    return (
      <Tabs value={v} onChange={setV} {...(variant ? { variant } : {})}>
        <TabsList aria-label="sections">
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
          <TabsTrigger value="c" disabled>
            C
          </TabsTrigger>
          <TabsTrigger value="d">D</TabsTrigger>
        </TabsList>
        <TabsContent value="a">Panel A</TabsContent>
        <TabsContent value="b">Panel B</TabsContent>
      </Tabs>
    );
  };

  it('switches panels and wires ARIA ids', async () => {
    render(<Demo />);
    const b = screen.getByRole('tab', { name: 'B' });
    expect(b).toHaveAttribute('aria-selected', 'false');
    expect(b).toHaveAttribute('tabindex', '-1');
    await userEvent.click(b);
    expect(b).toHaveAttribute('aria-selected', 'true');
    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveTextContent('Panel B');
    expect(panel.getAttribute('aria-labelledby')).toBe(b.id);
    expect(screen.queryByText('Panel A')).not.toBeInTheDocument();
  });

  it('moves focus with arrow keys, Home and End, skipping disabled tabs', () => {
    render(<Demo variant="pill" />);
    const list = screen.getByRole('tablist');
    const [a, b, , d] = screen.getAllByRole('tab');
    a!.focus();
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(b).toHaveFocus();
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(d).toHaveFocus();
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(a).toHaveFocus();
    fireEvent.keyDown(list, { key: 'ArrowLeft' });
    expect(d).toHaveFocus();
    fireEvent.keyDown(list, { key: 'Home' });
    expect(a).toHaveFocus();
    fireEvent.keyDown(list, { key: 'End' });
    expect(d).toHaveFocus();
    fireEvent.keyDown(list, { key: 'Enter' });
    expect(d).toHaveFocus();
  });

  it('forwards onKeyDown and ignores lists without enabled tabs', () => {
    const onKeyDown = vi.fn();
    render(
      <Tabs value="x" onChange={() => {}}>
        <TabsList onKeyDown={onKeyDown}>
          <TabsTrigger value="x" disabled>
            X
          </TabsTrigger>
        </TabsList>
      </Tabs>
    );
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(onKeyDown).toHaveBeenCalled();
  });

  it('throws when parts are used outside <Tabs>', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<TabsTrigger value="a">A</TabsTrigger>)).toThrow('outside <Tabs>');
  });
});

describe('Tooltip', () => {
  it('shows after the delay on hover and hides on leave, calling child handlers', () => {
    vi.useFakeTimers();
    const onMouseEnter = vi.fn();
    const onMouseLeave = vi.fn();
    render(
      <Tooltip content="Help text" side="bottom" delay={100}>
        <button onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
          Hover me
        </button>
      </Tooltip>
    );
    const btn = screen.getByRole('button');
    fireEvent.mouseEnter(btn);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(100));
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Help text');
    expect(btn).toHaveAttribute('aria-describedby', tip.id);
    fireEvent.mouseLeave(btn);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(onMouseEnter).toHaveBeenCalled();
    expect(onMouseLeave).toHaveBeenCalled();
  });

  it('responds to focus and blur, restarting the timer', () => {
    vi.useFakeTimers();
    const onFocus = vi.fn();
    render(
      <Tooltip content="Tip">
        <button onFocus={onFocus}>F</button>
      </Tooltip>
    );
    const btn = screen.getByRole('button');
    fireEvent.focus(btn);
    fireEvent.focus(btn);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.blur(btn);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(onFocus).toHaveBeenCalledTimes(2);
  });

  it('renders only the child when disabled', () => {
    const { container } = render(
      <Tooltip content="x" disabled>
        <button>Plain</button>
      </Tooltip>
    );
    expect(container.firstChild).toBe(screen.getByRole('button'));
  });
});

describe('Textarea', () => {
  it('inherits id, invalid state and descriptions from FormField', () => {
    render(
      <FormField label="Notes" hint="Optional" error="Too long" id="notes">
        <Textarea aria-describedby="extra" />
      </FormField>
    );
    const ta = screen.getByLabelText('Notes');
    expect(ta).toHaveAttribute('id', 'notes');
    expect(ta).toHaveAttribute('aria-invalid', 'true');
    expect(ta.getAttribute('aria-describedby')).toBe('extra notes-hint notes-error');
  });

  it('auto-resizes to content and forwards refs', async () => {
    const fnRef = vi.fn();
    const onChange = vi.fn();
    const { rerender } = render(<Textarea ref={fnRef} autoResize defaultValue="" onChange={onChange} />);
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(fnRef).toHaveBeenCalledWith(ta);
    Object.defineProperty(ta, 'scrollHeight', { value: 77, configurable: true });
    await userEvent.type(ta, 'hi');
    expect(ta.style.height).toBe('77px');
    expect(onChange).toHaveBeenCalled();
    expect(ta.className).toContain('resize-none');

    const objRef = createRef<HTMLTextAreaElement>();
    rerender(<Textarea ref={objRef} disabled />);
    expect(objRef.current).toBeDisabled();
  });
});

describe('Checkbox', () => {
  it('labels, toggles and supports indeterminate', async () => {
    const onChange = vi.fn();
    const ref = createRef<HTMLInputElement>();
    const { rerender } = render(<Checkbox ref={ref} label="Accept" indeterminate onChange={onChange} />);
    const box = screen.getByLabelText('Accept') as HTMLInputElement;
    expect(box.indeterminate).toBe(true);
    await userEvent.click(box);
    expect(onChange).toHaveBeenCalled();
    rerender(<Checkbox ref={ref} label="Accept" onChange={onChange} />);
    expect(box.indeterminate).toBe(false);
    expect(ref.current).toBe(box);
  });

  it('takes disabled state and descriptions from FormField', () => {
    const fn = vi.fn();
    render(
      <FormField hint="h" disabled id="cb">
        <Checkbox ref={fn} />
      </FormField>
    );
    const box = screen.getByRole('checkbox');
    expect(box).toBeDisabled();
    expect(box).toHaveAttribute('aria-describedby', 'cb-hint');
    expect(fn).toHaveBeenCalledWith(box);
  });
});

describe('Drawer', () => {
  it('renders nothing when closed', () => {
    render(
      <Drawer open={false} onClose={() => {}}>
        x
      </Drawer>
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('labels the dialog, locks scroll and closes via button, Escape and backdrop', async () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Drawer open onClose={onClose} title="Details" description="More" side="left" size="lg">
        <input aria-label="first" />
      </Drawer>
    );
    const dialog = screen.getByRole('dialog');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)).toHaveTextContent(
      'Details'
    );
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)).toHaveTextContent(
      'More'
    );
    expect(document.body.style.overflow).toBe('hidden');

    await userEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(dialog.previousElementSibling!);
    expect(onClose).toHaveBeenCalledTimes(3);

    rerender(
      <Drawer open={false} onClose={onClose}>
        x
      </Drawer>
    );
    expect(document.body.style.overflow).toBe('');
  });

  it('traps Tab focus inside the panel', () => {
    render(
      <Drawer open onClose={() => {}} hideCloseButton title="T">
        <button>one</button>
        <button>two</button>
      </Drawer>
    );
    const one = screen.getByRole('button', { name: 'one' });
    const two = screen.getByRole('button', { name: 'two' });
    expect(one).toHaveFocus();
    two.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(one).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(two).toHaveFocus();
  });

  it('honours dismiss flags and focuses the panel when nothing is focusable', () => {
    const onClose = vi.fn();
    render(
      <Drawer
        open
        onClose={onClose}
        hideCloseButton
        dismissOnEscape={false}
        dismissOnBackdropClick={false}
      >
        text only
      </Drawer>
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(dialog.previousElementSibling!);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('Skeleton', () => {
  it('maps numbers to px, tailwind tokens to classes and strings to styles', () => {
    const { container, rerender } = render(<Skeleton width={40} height="h-4" shape="circle" />);
    let el = container.firstChild as HTMLElement;
    expect(el.style.width).toBe('40px');
    expect(el.className).toContain('h-4');
    expect(el.className).toContain('rounded-full');
    rerender(<Skeleton width="50%" shape="text" style={{ opacity: 0.5 }} />);
    el = container.firstChild as HTMLElement;
    expect(el.style.width).toBe('50%');
    expect(el.style.opacity).toBe('0.5');
    expect(el.className).toContain('h-3');
    rerender(<Skeleton width="w-10" />);
    expect((container.firstChild as HTMLElement).className).toContain('w-10');
  });
});

describe('Radio', () => {
  it('selects within a group and respects group disabled', async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <RadioGroup name="plan" value="free" onChange={onChange}>
        <Radio value="free" label="Free" />
        <Radio value="pro" label="Pro" />
      </RadioGroup>
    );
    expect(screen.getByLabelText('Free')).toBeChecked();
    expect(screen.getByLabelText('Pro')).toHaveAttribute('name', 'plan');
    await userEvent.click(screen.getByLabelText('Pro'));
    expect(onChange).toHaveBeenCalledWith('pro');

    rerender(
      <RadioGroup disabled>
        <Radio value="x" label="X" />
      </RadioGroup>
    );
    expect(screen.getByLabelText('X')).toBeDisabled();
  });

  it('works standalone', () => {
    render(<Radio value="solo" checked readOnly id="solo" />);
    expect(screen.getByRole('radio')).toBeChecked();
  });
});

describe('ConfirmModal', () => {
  it('confirms and cancels', async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <ConfirmModal open onClose={onClose} onConfirm={onConfirm} title="Delete?" message="Gone" variant="danger" confirmLabel="Delete" />
    );
    expect(screen.getByText('Gone')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
  });

  it('disables actions while loading and renders nothing when closed', () => {
    const { rerender } = render(
      <ConfirmModal open loading onClose={() => {}} onConfirm={() => {}} title="T" message="M" />
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    rerender(<ConfirmModal open={false} onClose={() => {}} onConfirm={() => {}} title="T" message="M" />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Table, Card, Badge, EmptyState', () => {
  it('render their parts', () => {
    render(
      <>
        <Table aria-label="t">
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow selected hover={false}>
              <TableCell>Row</TableCell>
            </TableRow>
          </TableBody>
          <TableFooter>
            <TableRow>
              <TableCell>Foot</TableCell>
            </TableRow>
          </TableFooter>
        </Table>
        <Card interactive>
          <CardHeader>
            <CardTitle>Title</CardTitle>
            <CardDescription>Desc</CardDescription>
          </CardHeader>
          <CardContent>Body</CardContent>
          <CardFooter>Foot2</CardFooter>
        </Card>
        <Badge dot variant="success">
          ok
        </Badge>
        <EmptyState size="sm" icon={<svg />} title="Nothing" description="Empty" action={<button>Add</button>} />
        <EmptyState size="lg" icon={<svg />} title="Big" />
        <EmptyState title="Mid" icon={<svg />} />
      </>
    );
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getAllByRole('row')[1]).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Title')).toBeInTheDocument();
    expect(screen.getByText('ok').querySelector('[aria-hidden]')).not.toBeNull();
    expect(screen.getByText('Nothing').className).toContain('text-body');
    expect(screen.getByText('Big').className).toContain('text-h2');
    expect(screen.getByText('Mid').className).toContain('text-h3');
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
  });
});

describe('Select', () => {
  it.each(['sm', 'md', 'lg'] as const)('size %s inherits FormField state', (size) => {
    render(
      <FormField label="Tier" error="Pick one" id={`tier-${size}`}>
        <Select size={size}>
          <option>a</option>
        </Select>
      </FormField>
    );
    const sel = screen.getByLabelText('Tier');
    expect(sel).toHaveAttribute('aria-invalid', 'true');
    expect(sel).toHaveAttribute('aria-describedby', `tier-${size}-error`);
  });
});

describe('Avatar', () => {
  it('falls back to initials when the image fails', () => {
    render(<Avatar src="/x.png" name="Ada Lovelace King" />);
    const img = screen.getByRole('img');
    expect(img).toHaveAttribute('alt', 'Ada Lovelace King');
    fireEvent.error(img);
    expect(screen.getByText('AL')).toBeInTheDocument();
  });

  it('shows ? without a usable name', () => {
    const { container, rerender } = render(<Avatar />);
    expect(container).toHaveTextContent('?');
    rerender(<Avatar name="   " />);
    expect(container).toHaveTextContent('?');
  });
});

describe('Progress', () => {
  it('clamps values and reports them', () => {
    const { rerender } = render(<Progress value={150} max={200} label="Upload" tone="success" />);
    const bar = screen.getByRole('progressbar', { name: 'Upload' });
    expect(bar).toHaveAttribute('aria-valuenow', '150');
    expect((bar.firstChild as HTMLElement).style.width).toBe('75%');
    rerender(<Progress value={-5} label="Upload" />);
    expect(bar).toHaveAttribute('aria-valuenow', '0');
    rerender(<Progress label="Upload" />);
    expect(bar).not.toHaveAttribute('aria-valuenow');
    expect((bar.firstChild as HTMLElement).style.width).toBe('30%');
  });
});

describe('Switch', () => {
  it('toggles and reflects state', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<Switch checked={false} onChange={onChange} aria-label="Wifi" size="sm" />);
    await userEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenCalledWith(true);
    rerender(<Switch checked onChange={onChange} aria-label="Wifi" />);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });
});

describe('Banner', () => {
  it('uses alert role for warnings and can be dismissed', async () => {
    const onDismiss = vi.fn();
    render(
      <Banner variant="warning" title="Heads up" action={<button>Fix</button>} onDismiss={onDismiss}>
        Details
      </Banner>
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Heads up');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('uses status role for info and accepts a custom icon', () => {
    render(<Banner icon={<span data-testid="ic" />}>Note</Banner>);
    expect(screen.getByRole('status')).toHaveTextContent('Note');
    expect(screen.getByTestId('ic')).toBeInTheDocument();
  });
});
