<script lang="ts">
  interface Props {
    checked?: boolean;
    disabled?: boolean;
    onchange?: (checked: boolean) => void;
    id?: string;
    label?: string;
    class?: string;
  }

  let {
    checked = $bindable(false),
    disabled = false,
    onchange,
    id,
    label = "Toggle switch",
    class: className = "",
  }: Props = $props();

  function toggle() {
    if (disabled) return;
    checked = !checked;
    onchange?.(checked);
  }
</script>

<button
  {id}
  type="button"
  role="switch"
  aria-checked={checked}
  aria-label={label}
  {disabled}
  onclick={toggle}
  class="relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-200 ease-in-out hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent before:content-[''] before:absolute before:-inset-y-1.5 before:-inset-x-0.5 {checked
    ? 'bg-accent border-accent'
    : 'bg-bg-inset border-line-strong'} {className}"
>
  <span
    aria-hidden="true"
    class="pointer-events-none inline-block h-3 w-3 transform rounded-full shadow-xs transition-transform duration-200 ease-in-out {checked
      ? 'translate-x-3 bg-accent-fg'
      : 'translate-x-0.5 bg-fg'}"
  ></span>
</button>
