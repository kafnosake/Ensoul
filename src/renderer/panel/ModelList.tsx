import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, type CatalogProvider, type ModelPick } from '../core/api';
import { t } from '../core/i18n';
import { AnchoredPopover } from '../ui/popover';
import { imeOwnsKey } from './chat/imeKeys';

function modelSearchText(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim();
}

/** 当前选择和模型目录分别加载，单项失败时仍可保留另一项结果。 */
type Settled<T> = { ok: true; value: T } | { ok: false; error: string };

async function settle<T>(call: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await call() };
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : String(error ?? '') };
  }
}

type ModelChange = { pick: string; think?: never } | { pick?: never; think: string };

const NO_SELECTION: ModelPick = { pick: '', provider: '', name: '', hasKey: true, think: '' };

function receivedModel(value: ModelPick): ModelPick {
  if (!value || typeof value.pick !== 'string' || typeof value.provider !== 'string'
    || typeof value.name !== 'string' || typeof value.hasKey !== 'boolean'
    || (value.think != null && typeof value.think !== 'string')
    || (value.followsDefault !== undefined && typeof value.followsDefault !== 'boolean')) {
    throw new Error(t('未收到有效的模型状态。'));
  }
  return { ...value, think: value.think ?? '' };
}

function receivedCatalog(value: CatalogProvider[]): CatalogProvider[] {
  if (!Array.isArray(value) || value.some(group => !group || typeof group.key !== 'string' || typeof group.label !== 'string'
    || !Array.isArray(group.models) || group.models.some(model => !model || typeof model.id !== 'string' || typeof model.name !== 'string'))) {
    throw new Error(t('未收到有效的模型目录。'));
  }
  return value;
}

function confirms(change: ModelChange, receipt: ModelPick): boolean {
  if (change.pick !== undefined) {
    return change.pick ? receipt.pick === change.pick && receipt.followsDefault !== true : receipt.followsDefault !== false;
  }
  // Old hosts returned the inherited thinking level after clearing an override.
  return receipt.think === change.think || (change.think === '' && receipt.followsDefault === undefined);
}

interface PickerRequests {
  panelId: string;
  loading: boolean;
  saving: boolean;
  modelRevision: number;
}

// auto 用空串委托给模型接口，off 才是明确关闭。medium 的按钮缩写为 mid。
const THINKS: { v: string; label: string; hint(): string }[] = [
  { v: '', label: 'auto', hint: () => t('不限制（默认）：一个思考参数都不发，随接口自己的默认行为') },
  { v: 'off', label: 'off', hint: () => t('关掉思考：按提供方的方式要求它别想') },
  { v: 'low', label: 'low', hint: () => t('少想一点：更快、更省') },
  { v: 'medium', label: 'mid', hint: () => t('标准思考量（medium）') },
  { v: 'high', label: 'high', hint: () => t('想得更深：更准，但更慢也更贵') },
];

/** 会话的模型和思考档位。目录按设置中的提供方分组，浮层锚定在输入栏的模型按钮上。 */
export function ModelList({ panelId, anchor, onClose, onModelChanged, onOpenSettings, id, focusOnOpen = true }: {
  panelId: string;
  anchor: HTMLElement | null;
  onClose(): void;
  onModelChanged?(receipt: ModelPick): void;
  onOpenSettings?(): void;
  id?: string;
  focusOnOpen?: boolean;
}) {
  const [now, setNow] = useState<ModelPick>(NO_SELECTION);
  const [groups, setGroups] = useState<CatalogProvider[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ change: ModelChange; error: string } | null>(null);
  const current = useRef<PickerRequests | null>(null);
  const closeHandler = useRef(onClose);
  useLayoutEffect(() => { closeHandler.current = onClose; }, [onClose]);

  const close = () => {
    if (current.current?.panelId !== panelId) return;
    current.current = null;
    closeHandler.current();
  };

  const load = async () => {
    const requests = current.current;
    if (requests?.panelId !== panelId || requests.loading || requests.saving) return;
    requests.loading = true;
    const modelRevision = requests.modelRevision;
    setBusy(true);
    setError('');
    const [me, cat] = await Promise.all([
      settle(async () => receivedModel(await api.model.get(panelId))),
      settle(async () => receivedCatalog(await api.model.catalog())),
    ]);
    if (current.current !== requests) return;
    requests.loading = false;
    const currentModel = requests.modelRevision === modelRevision;
    if (me.ok && currentModel) {
      setNow(me.value);
      onModelChanged?.(me.value);
    }
    if (cat.ok) setGroups(cat.value);
    const why = [
      !me.ok && currentModel ? me.error || t('未收到有效的模型状态。') : '',
      !cat.ok ? cat.error || t('未收到有效的模型目录。') : '',
    ];
    setError(why.filter(Boolean).join(' · '));
    setBusy(false);
  };

  useLayoutEffect(() => {
    const requests = { panelId, loading: false, saving: false, modelRevision: 0 };
    current.current = requests;
    setNow(NO_SELECTION);
    setGroups([]);
    setSaving(false);
    setSaveError(null);
    void load();
    return () => { if (current.current === requests) current.current = null; };
  }, [panelId]);

  const save = async (change: ModelChange) => {
    const requests = current.current;
    if (requests?.panelId !== panelId || requests.saving) return;
    requests.saving = true;
    setSaving(true);
    setSaveError(null);
    const patch = { ...change, fromCatalog: true };
    const result = await settle(async () => {
      const receipt = receivedModel(await api.model.set(panelId, patch));
      if (!confirms(change, receipt)) throw new Error(t('模型设置未生效。'));
      return receipt;
    });
    if (current.current !== requests) return;
    requests.saving = false;
    setSaving(false);
    if (!result.ok) {
      setSaveError({ change, error: result.error });
      return;
    }
    requests.modelRevision++;
    setNow(result.value);
    onModelChanged?.(result.value);
    if (change.pick !== undefined && current.current === requests) {
      const popup = anchor?.ownerDocument?.activeElement?.closest?.('.model-list');
      if (popup && (!id || popup.id === id)) anchor?.focus({ preventScroll: true });
      close();
    }
  };

  const pick = (value: string): Promise<void> => save({ pick: value });
  const setThink = (level: string) => save({ think: level });

  const listId = useId();
  const search = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const compositionEndedAt = useRef(0);
  const queryRef = useRef('');
  const cursorRef = useRef<string | null>(null);
  const [searchText, setSearchText] = useState('');
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);

  const matches = useMemo(() => {
    if (!query) return groups;
    const terms = query.split(/\s+/);
    return groups.flatMap(group => {
      const provider = modelSearchText(`${group.label} ${group.key}`);
      const models = group.models.filter(model => {
        const text = `${provider} ${modelSearchText(`${model.name} ${model.id}`)}`;
        return terms.every(term => text.includes(term));
      });
      return models.length ? [{ ...group, models }] : [];
    });
  }, [groups, query]);
  const hasModels = groups.some(group => group.models.length > 0);
  const choices = useMemo(() => matches.flatMap(group => group.models.map(model => `${group.key}::${model.id}`)), [matches]);
  const optionIds = useMemo(() => new Map(choices.map((value, index) => [value, `${listId}-${index}`])), [choices, listId]);
  const first = !query && optionIds.has(now.pick) ? now.pick : choices[0];
  const activeValue = cursor && optionIds.has(cursor) ? cursor : first;
  useLayoutEffect(() => {
    activeOption.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeValue, busy, choices]);

  const updateSearch = (text: string) => {
    setSearchText(text);
    if (composing.current) return;
    const next = modelSearchText(text);
    if (queryRef.current === next) return;
    queryRef.current = next;
    cursorRef.current = null;
    setQuery(next);
    setCursor(null);
  };
  const canChoose = () => !busy && !saving && !composing.current && queryRef.current === query;
  const choose = (value: string) => {
    if (canChoose() && optionIds.has(value)) void pick(value);
  };
  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const { key } = event;
    if (key !== 'Enter' && key !== 'ArrowDown' && key !== 'ArrowUp') return;
    if (composing.current || imeOwnsKey(event, compositionEndedAt.current)) {
      if (key === 'Enter') event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!canChoose() || !first) return;
    const current = cursorRef.current && optionIds.has(cursorRef.current) ? cursorRef.current : first;
    if (key === 'Enter') {
      if (!event.repeat) choose(current);
      return;
    }
    const index = choices.indexOf(current) + (key === 'ArrowDown' ? 1 : -1);
    const next = choices[Math.max(0, Math.min(index, choices.length - 1))];
    cursorRef.current = next;
    setCursor(next);
  };

  return (
    <AnchoredPopover
      anchor={anchor}
      className="model-list"
      align="right"
      id={id}
      role="dialog"
      ariaLabel={t('这个会话用哪个模型')}
      focusOnOpen={focusOnOpen}
      returnFocus
      onClose={close}
    >
      <div className="ml-search">
        <input
          ref={search}
          type="search"
          className="ml-filter"
          role="combobox"
          aria-label={t('搜索模型')}
          aria-controls={listId}
          aria-expanded={!busy && choices.length > 0}
          aria-autocomplete="list"
          aria-activedescendant={!busy && activeValue ? optionIds.get(activeValue) : undefined}
          placeholder={t('搜索模型')}
          value={searchText}
          onChange={(event) => updateSearch(event.currentTarget.value)}
          onCompositionStart={() => {
            composing.current = true;
            compositionEndedAt.current = 0;
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            compositionEndedAt.current = Date.now();
            updateSearch(event.currentTarget.value);
          }}
          onKeyDown={onSearchKeyDown}
        />
        {searchText && (
          <button type="button" className="ml-clear" onClick={() => { updateSearch(''); search.current?.focus({ preventScroll: true }); }}>
            {t('清空')}
          </button>
        )}
      </div>
      <div className="ml-head">
        <span>{t('这个会话用哪个模型')}</span>
        <button onClick={() => void load()} disabled={busy || saving}>
          {t('刷新')}
        </button>
      </div>

      <div className="ml-think">
        <span className="ml-think-label">{t('思考水平')}</span>
        <div className="ml-think-opts">
          {THINKS.map((item) => (
            <button
              key={item.v}
              className={`ml-think-btn${(now.think ?? '') === item.v ? ' is-on' : ''}`}
              title={item.hint()}
              aria-pressed={now.think === item.v}
              disabled={saving}
              onClick={() => void setThink(item.v)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {!now.hasKey && <div className="ml-note">{t('当前这个提供方还没配密钥，发不出去。')}</div>}
      {saveError && (
        <div className="ml-note is-error" role="alert">
          <span>{saveError.error ? t('保存失败：{why}', { why: saveError.error }) : t('保存失败')}</span>
          <button onClick={() => void save(saveError.change)} disabled={saving}>{t('重试保存')}</button>
        </div>
      )}

      <div className="ml-items">
        {busy && <div className="ml-note">{t('正在读取提供方…')}</div>}
        {!busy && error && (
          <div className="ml-note is-error" role="alert">
            <span>{`${t('读取失败：')}${error}`}</span>
            <button onClick={() => void load()} disabled={saving}>{t('重试')}</button>
          </div>
        )}
        {!busy && !error && !hasModels && (
          <div className="ml-note" role="status">{groups.length ? t('提供方还没有配置模型。') : t('还没有可用的提供方。')}</div>
        )}
        {!busy && !error && query && hasModels && !choices.length && (
          <div className="ml-note" role="status">{t('没有匹配的内容')}</div>
        )}
        <div className="ml-results" id={listId} role="listbox" aria-label={t('搜索模型')}>
          {!busy && matches.map((g) => (
            <div className="ml-group" key={g.key} role="group" aria-label={g.label}>
              <div className="ml-group-head">
                <span className="ml-group-name">{g.label}</span>
                <span className={`ml-key${g.hasKey ? '' : ' is-missing'}`}>{g.hasKey ? t('已配密钥') : t('没密钥')}</span>
              </div>
              {g.models.map((m) => {
                const value = `${g.key}::${m.id}`;
                const active = value === activeValue;
                return (
                  <button
                    key={value}
                    id={optionIds.get(value)}
                    ref={active ? activeOption : undefined}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={active}
                    aria-current={value === now.pick ? true : undefined}
                    className={`ml-row${value === now.pick ? ' is-on' : ''}${active ? ' is-active' : ''}`}
                    title={m.id}
                    disabled={saving}
                    onClick={() => choose(value)}
                  >
                    <span className="ml-dot" />
                    <span className="ml-name">{m.name}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>

      <div className="ml-foot">
        <button
          onClick={() => void pick('')}
          title={t('跟随默认模型')}
          aria-label={t('跟默认')}
          aria-pressed={now.followsDefault === true}
          disabled={saving}
        >
          {t('跟默认')}{now.followsDefault === true && <span aria-hidden="true"> ✓</span>}
        </button>
        {onOpenSettings ? (
          <button
            type="button"
            className="ml-path"
            disabled={saving}
            onClick={() => {
              const requests = current.current;
              if (requests?.panelId !== panelId || requests.saving) return;
              current.current = null;
              onOpenSettings();
            }}
          >
            {t('在设置里加提供方')}
          </button>
        ) : <span className="ml-path">{t('在设置里加提供方')}</span>}
      </div>
    </AnchoredPopover>
  );
}
