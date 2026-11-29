import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { message, type InterfaceLocale } from "@ohtia/contracts";

/** One choosable entry; `detail` is the secondary line that tells same-named models apart. */
export interface ModelChoice {
  readonly value: string;
  readonly name: string;
  readonly detail?: string;
  readonly disabled?: boolean;
}

const fold = (value: string) =>
  value.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC").toLowerCase();

/** The entries whose name or identifier contains the query, ignoring case and accents. */
export function matchingModels(models: readonly ModelChoice[], query: string) {
  const needle = fold(query);
  return needle
    ? models.filter(
        (model) => fold(model.name).includes(needle) || fold(model.value).includes(needle),
      )
    : models;
}

/** How long the query must stay unchanged before an empty result is announced. */
const emptyAnnouncementDelay = 500;

const isEnter = (event: { key: string; code: string }) =>
  event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter";

/**
 * An editable APG combobox with a listbox popup. Closed, the field shows the confirmed choice;
 * typing filters the list, Enter chooses the active option and Escape restores the confirmed text.
 */
export function ModelCombobox({
  id,
  label,
  locale,
  pinned = [],
  models,
  value,
  text,
  placeholder,
  locked = false,
  disabled = false,
  describedBy,
  inputRef,
  after,
  onChoose,
}: {
  readonly id: string;
  readonly label: string;
  readonly locale: InterfaceLocale;
  /** Options that stay first and are never filtered out. */
  readonly pinned?: readonly ModelChoice[];
  readonly models: readonly ModelChoice[];
  /** The confirmed value. */
  readonly value: string;
  /** The confirmed value's text, shown while the list is closed. */
  readonly text: string;
  readonly placeholder: string;
  /** A save is in progress: the list still opens and filters, but nothing can be chosen. */
  readonly locked?: boolean;
  readonly disabled?: boolean;
  readonly describedBy?: string | undefined;
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly after?: ReactNode;
  readonly onChoose: (value: string) => void;
}) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [activeValue, setActiveValue] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  // A choice or Escape selects the closed text, as focusing the field does, so typing starts anew.
  // It runs before paint, once the field shows the closed text.
  const selectOnClose = useRef(false);
  useLayoutEffect(() => {
    if (open || !selectOnClose.current) return;
    selectOnClose.current = false;
    const field = document.getElementById(id);
    if (field instanceof HTMLInputElement && field === document.activeElement) field.select();
  }, [open, id]);
  const composing = useRef(false);
  // As in the command palette: Linux IBus Hangul delivers no keydown while composing, so the first
  // ordinary keydown after an unannounced compositionend belongs to the composition, and Windows
  // Korean IME can repeat Enter after compositionend, before keyup.
  const announced = useRef(true);
  const unannouncedEnding = useRef(false);
  const confirmingEnter = useRef(false);
  const interrupt = () => {
    announced.current = true;
    unannouncedEnding.current = false;
  };
  const filtered = matchingModels(models, query);
  const matches = [...pinned, ...filtered];
  const active =
    matches.find((option) => option.value === activeValue) ??
    (query ? (filtered[0] ?? matches[0]) : matches.find((option) => option.value === value)) ??
    matches[0];
  const activeIndex = active ? matches.indexOf(active) : -1;
  // With nothing to show, the popup is reported collapsed and not rendered, while the field stays
  // in its typing state so that Escape still restores the confirmed text.
  const expanded = open && matches.length > 0;
  const optionId = (index: number) => `${listId}-${String(index)}`;
  useEffect(() => {
    if (open && activeIndex >= 0)
      list.current
        ?.querySelector(`[id="${optionId(activeIndex)}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, listId]);
  const show = (current: string) => {
    if (disabled) return;
    setDraft(current);
    setQuery("");
    setActiveValue(undefined);
    setOpen(true);
  };
  const close = () => {
    composing.current = false;
    setOpen(false);
    setQuery("");
    setActiveValue(undefined);
  };
  const empty =
    open && query && !filtered.length ? message(locale, "agents.noModelMatches", { query }) : "";
  // The status speaks the empty result once typing pauses, not once per keystroke.
  const [settledEmpty, setSettledEmpty] = useState("");
  useEffect(() => {
    setSettledEmpty("");
    if (!empty) return;
    const timer = setTimeout(() => {
      setSettledEmpty(empty);
    }, emptyAnnouncementDelay);
    return () => {
      clearTimeout(timer);
    };
  }, [empty]);
  const choose = (option: ModelChoice | undefined) => {
    if (!option || option.disabled || locked) return;
    selectOnClose.current = true;
    close();
    if (option.value !== value) onChoose(option.value);
  };
  return (
    <div className="model-combobox">
      <span className="primitive-announcement" role="status" aria-live="polite" aria-atomic="true">
        {settledEmpty}
      </span>
      <label htmlFor={id}>{label}</label>
      <input
        ref={inputRef}
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={expanded && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        aria-describedby={describedBy}
        aria-disabled={locked || undefined}
        data-model-value={value}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        title={text || undefined}
        value={open ? draft : text}
        onFocus={(event) => {
          event.currentTarget.select();
        }}
        onClick={(event) => {
          if (!open) show(event.currentTarget.value);
        }}
        onPointerDown={interrupt}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setDraft(next);
          if (!open) setOpen(true);
          // A composition, such as Korean, filters only when it ends.
          if (composing.current) return;
          setQuery(next);
          setActiveValue(undefined);
        }}
        onCompositionStart={(event) => {
          composing.current = true;
          announced.current = false;
          if (!open) show(event.currentTarget.value);
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          unannouncedEnding.current = !announced.current;
          setDraft(event.currentTarget.value);
          setQuery(event.currentTarget.value);
          setActiveValue(undefined);
        }}
        onBlur={() => {
          confirmingEnter.current = false;
          interrupt();
          if (open) close();
        }}
        onKeyUp={(event) => {
          if (isEnter(event)) confirmingEnter.current = false;
        }}
        onKeyDown={(event) => {
          const endingKey = unannouncedEnding.current;
          unannouncedEnding.current = false;
          announced.current = true;
          if (event.defaultPrevented) return;
          if (
            event.nativeEvent.isComposing ||
            composing.current ||
            // eslint-disable-next-line @typescript-eslint/no-deprecated -- IME confirmation may report 229 after compositionend.
            event.keyCode === 229
          ) {
            if (isEnter(event)) confirmingEnter.current = true;
            return;
          }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) {
              show(event.currentTarget.value);
              return;
            }
            if (event.altKey || !matches.length) return;
            const step = event.key === "ArrowDown" ? 1 : -1;
            const next = Math.max(0, Math.min(matches.length - 1, activeIndex + step));
            setActiveValue(matches[next]?.value);
          } else if (event.key === "Enter" && open) {
            event.preventDefault();
            if (!event.repeat && !confirmingEnter.current && !endingKey) choose(active);
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            selectOnClose.current = true;
            close();
          }
        }}
      />
      {after}
      {expanded && (
        <div
          ref={list}
          id={listId}
          role="listbox"
          aria-label={label}
          className="model-combobox-list"
          lang={locale}
        >
          {matches.map((option, index) => (
            <div
              key={option.value}
              id={optionId(index)}
              role="option"
              aria-selected={index === activeIndex}
              aria-disabled={option.disabled || undefined}
              aria-labelledby={optionId(index) + "-name"}
              aria-describedby={option.detail ? optionId(index) + "-detail" : undefined}
              data-model-option={option.value}
              className="model-combobox-option"
              onPointerDown={(event) => {
                event.preventDefault();
              }}
              onPointerMove={() => {
                setActiveValue(option.value);
              }}
              onClick={() => {
                choose(option);
              }}
            >
              <span id={optionId(index) + "-name"}>{option.name}</span>
              {option.detail && <small id={optionId(index) + "-detail"}>{option.detail}</small>}
            </div>
          ))}
        </div>
      )}
      {empty && (
        <p className="model-combobox-empty" aria-hidden="true">
          {empty}
        </p>
      )}
    </div>
  );
}
