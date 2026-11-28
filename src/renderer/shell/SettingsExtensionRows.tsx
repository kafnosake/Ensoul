import React, { useEffect, useId, useRef, useState } from 'react';
import { api, type ExtSnapshot } from '../core/api';
import { t } from '../core/i18n';
import type { PluginInfo, PluginParamDecl } from '../../shared/types';
import { useOpenKeys } from './useOpenKeys';

function ExtensionToggle({ name, enabled, onEnable }: { name: string; enabled: boolean; onEnable(on: boolean): void }) {
  const action = t(enabled ? '停用' : '启用');
  return (
    <button type="button" className="extension-enable" aria-label={action + ' ' + name} onClick={() => onEnable(!enabled)}>
      {action}
    </button>
  );
}

/**
 * 一条技能在设置里的样子：一行标题，点开是它自己的详情。
 *
 * 详情**就地落在这一条下面**（说明全文 + 正文 + 它在哪个目录里），
 * 不再往页面下方摆一个"技能预览"窗口 —— 那种窗口一屏技能时跟哪一行都对不上号。
 * 正文按需读：没展开过就不去翻那个文件。
 */
export function SkillRow({
  skill,
  open,
  onOpen,
  onEnable,
}: {
  skill: ExtSnapshot['skills'][number];
  open: boolean;
  onOpen(): void;
  onEnable(on: boolean): void;
}) {
  const detailsId = useId();
  const labelId = detailsId + '-name';
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open || text !== null) return;
    let dead = false;
    api.ext
      .readSkill(skill.name)
      .then((t) => {
        if (!dead) setText(t);
      })
      .catch((e: any) => {
        if (!dead) setErr(String(e?.message ?? e));
      });
    return () => {
      dead = true;
    };
  }, [open, skill.name, text]);

  const size = skill.bytes < 1024 ? `${skill.bytes}B` : `${(skill.bytes / 1024).toFixed(1)}k`;

  return (
    <div className={`ext-skill${skill.enabled ? '' : ' is-off'}${open ? ' is-open' : ''}`}>
      <div className="extension-heading">
        <button type="button" className="ext-skill-head" onClick={onOpen}
          aria-expanded={open} aria-controls={detailsId} aria-labelledby={labelId}
          title={open ? '收起' : '展开：说明、正文、它在哪个目录'}>
          <span className="plg-caret" aria-hidden="true">▸</span>
          <span className="ext-name" id={labelId}>{skill.name}</span>
          <span className="ext-desc" title={skill.description ? t(skill.description) : undefined}>
            {t(skill.description) || t('（没写说明）')}
          </span>
          <span className="ext-src" title={skill.root}>{skill.source}</span>
          <span className="ext-size">{size}</span>
        </button>
        <ExtensionToggle name={skill.name} enabled={skill.enabled} onEnable={onEnable} />
      </div>

      <div className="ext-skill-body" id={detailsId} hidden={!open}>
        {open && (
          <>
            <div className="ext-skill-desc">{t(skill.description) || t('（没写说明）')}</div>
            <div className="ext-skill-path mono">{skill.root}</div>
            {err ? (
              <div className="ext-blank">正文读不出来：{err}</div>
            ) : text === null ? (
              <div className="ext-blank">{t('读正文…')}</div>
            ) : (
              <pre className="ext-skill-pre">{text}</pre>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** 插件的参数、工具和目录在原行下方展开。 */
export function PluginRow({
  p,
  open,
  onOpen,
  onEnable,
  onParam,
}: {
  p: PluginInfo;
  open: boolean;
  onOpen(): void;
  onEnable(on: boolean): void;
  onParam(plugin: string, key: string, value: string | number | boolean | null): void;
}) {
  const detailsId = useId();
  const labelId = detailsId + '-name';
  const changed = p.params.filter((d) => p.values[d.key] !== d.default).length;
  /** 展开着的工具们 —— 工具各自一条，点开看它自己是干什么的，开几个显示几个 */
  const openTool = useOpenKeys();
  return (
    <div className={`plg-row${p.enabled ? '' : ' is-off'}${open ? ' is-open' : ''}`}>
      <div className="extension-heading">
        <button type="button" className="plg-head" onClick={onOpen}
          aria-expanded={open} aria-controls={detailsId} aria-labelledby={labelId}
          title={open ? '收起' : '展开：参数、工具、目录'}>
          <span className="plg-caret" aria-hidden="true">▸</span>
          <span className="plg-name" id={labelId}>{p.name}</span>
          <span className="plg-desc">{p.error ? t('出错：{err}', { err: t(p.error) }) : t(p.description) || t('（没写说明）')}</span>
          {p.params.length > 0 && (
            <span className={`plg-badge${changed ? ' is-dirty' : ''}`} title={changed ? `改过 ${changed} 项` : '没改过'}>
              {p.params.length} 项可调
              {changed ? ` · 改了 ${changed}` : ''}
            </span>
          )}
        </button>
        <ExtensionToggle name={p.name} enabled={p.enabled} onEnable={onEnable} />
      </div>

      <div className="plg-body" id={detailsId} hidden={!open}>
        {open && (
          <>
            <div className="plg-meta">
              <span>面板：{p.panel ? `${p.panel.kind}（${p.panel.label}）` : '—'}</span>
              <span className="mono">{p.dir}</span>
            </div>

            {/* 工具逐条列、逐条展开 —— 挤成一行「工具：a、b、c」的话，
                每个工具自己干什么就永远看不见了（长了还会被切掉） */}
            <div className="plg-tools">
              <div className="plg-tools-title">工具{p.tools.length ? ` · ${p.tools.length} 个` : ''}</div>
              {p.tools.length === 0 ? (
                <div className="plg-none">{t('没注册工具 —— 纯后台插件。')}</div>
              ) : (
                p.tools.map((tool) => (
                  <PluginToolRow key={tool.name} tool={tool}
                    open={openTool.has(tool.name)} onOpen={() => openTool.toggle(tool.name)} />
                ))
              )}
            </div>

            {p.params.length === 0 ? (
              <div className="plg-none">
                {t('没有可调参数 —— 要么它没什么需要调的，要么该在插件的')} <code>params</code> {t('里声明出来。')}
              </div>
            ) : (
              p.params.map((d) => (
                <ParamField key={d.key} decl={d} value={p.values[d.key]} onSet={(v) => onParam(p.name, d.key, v)} />
              ))
            )}
          </>
        )}
      </div>
    </div>
  );
}

function PluginToolRow({ tool, open, onOpen }: {
  tool: PluginInfo['tools'][number];
  open: boolean;
  onOpen(): void;
}) {
  const detailsId = useId();
  const labelId = detailsId + '-name';

  return (
    <div className={`plg-tool${open ? ' is-open' : ''}`}>
      <button type="button" className="plg-tool-head" onClick={onOpen}
        aria-expanded={open} aria-controls={detailsId} aria-labelledby={labelId}
        title={open ? '收起' : '展开：这个工具是干什么的'}>
        <span className="plg-caret" aria-hidden="true">▸</span>
        <span className="plg-tool-name mono" id={labelId}>{tool.name}</span>
        <span className="plg-tool-desc">{tool.description || '（没写说明）'}</span>
      </button>
      <div className="plg-tool-body" id={detailsId} hidden={!open}>
        {tool.description || '（这个工具没写说明 —— 模型看到的也只有名字）'}
      </div>
    </div>
  );
}

function audioInputChoices(devices: MediaDeviceInfo[]) {
  const inputs = devices.filter((device) => device.kind === 'audioinput' && device.deviceId !== 'default');
  return {
    options: inputs.flatMap((device, i) => device.deviceId
      ? [{ value: device.deviceId, label: device.label || t('麦克风 {n}', { n: i + 1 }) }]
      : []),
    named: inputs.length > 0 && inputs.every((device) => device.deviceId && device.label),
  };
}

/**
 * 一条参数控件。两个讲究：
 *
 *   · 开关和下拉**点下去就生效**（那一下就是决定）；文字和数字**离开这一格才提交**
 *     （onBlur / 回车）。因为改一条参数会让整个插件重新准备一次 —— 每敲一个字符来一次太吵。
 *   · 值跟默认不一样时右边冒出"恢复默认"：调过什么一眼看得见，也都回得去。
 */
function ParamField({
  decl,
  value,
  onSet,
}: {
  decl: PluginParamDecl;
  value: string | number | boolean;
  onSet(v: string | number | boolean | null): void;
}) {
  const [draft, setDraft] = useState(String(value ?? ''));
  // 本地即时响应状态，用户点击选中那一毫秒立刻展示并锁定，绝不回弹
  const [selectedVal, setSelectedVal] = useState<string>(String(value ?? decl.default ?? ''));
  const isAudio = decl.optionsFrom === 'audio-inputs';
  const [deviceOptions, setDeviceOptions] = useState<NonNullable<PluginParamDecl['options']>>([]);
  const [audioStatus, setAudioStatus] = useState<'checking' | 'named' | 'hidden' | 'requesting' | 'failed'>('checking');
  const audioRequest = useRef<(() => void) | null>(null);

  useEffect(() => {
    setDraft(String(value ?? ''));
    if (value !== undefined && value !== null) {
      setSelectedVal(String(value));
    }
  }, [value]);

  const dirty = value !== decl.default;

  useEffect(() => {
    if (!isAudio) return;
    let alive = true;
    const scan = async () => {
      try {
        const devices = audioInputChoices(await navigator.mediaDevices.enumerateDevices());
        if (!alive) return;
        setDeviceOptions(devices.options);
        setAudioStatus(devices.named ? 'named' : 'hidden');
      } catch {
        if (alive) setAudioStatus('hidden');
      }
    };
    void scan();
    return () => {
      alive = false;
      audioRequest.current?.();
      audioRequest.current = null;
    };
  }, [isAudio]);

  const requestAudioNames = async () => {
    if (audioRequest.current) return;
    let stream: MediaStream | undefined;
    const stop = () => {
      stream?.getTracks().forEach((track) => track.stop());
      stream = undefined;
    };
    audioRequest.current = stop;
    setAudioStatus('requesting');
    try {
      const media = navigator.mediaDevices;
      stream = await media.getUserMedia({ audio: true });
      if (audioRequest.current !== stop) return;
      // 设备名称可能只在媒体轨道活动时可见。
      const devices = audioInputChoices(await media.enumerateDevices());
      if (audioRequest.current !== stop) return;
      if (devices.options.length) setDeviceOptions(devices.options);
      setAudioStatus(devices.named ? 'named' : 'failed');
    } catch {
      if (audioRequest.current === stop) setAudioStatus('failed');
    } finally {
      stop();
      if (audioRequest.current === stop) audioRequest.current = null;
    }
  };

  const declaredOptions = decl.options ?? [];
  const options = isAudio
    ? [
      declaredOptions.find((option) => option.value === 'default') ?? { value: 'default', label: t('系统默认麦克风') },
      ...(deviceOptions.length ? deviceOptions : declaredOptions.filter((option) => option.value !== 'default')),
    ]
    : declaredOptions;
  const selectOptions = !selectedVal || options.some((option) => option.value === selectedVal)
    ? options
    : [...options, { value: selectedVal, label: selectedVal }];

  const commit = () => {
    if (decl.type === 'number') {
      const n = Number(draft);
      if (!Number.isFinite(n)) {
        setDraft(String(value ?? ''));
        return;
      }
      if (n !== value) onSet(n);
      return;
    }
    if (draft !== String(value ?? '')) onSet(draft);
  };

  return (
    <div className={'plg-param' + (dirty ? ' is-dirty' : '')}>
      <span className="plg-param-label" title={decl.hint || ''}>
        {decl.label}
        <span className="plg-param-hint">{decl.hint || ''}</span>
      </span>

      <span className={`plg-param-input${isAudio ? ' is-audio' : ''}`}>
        {decl.type === 'bool' ? (
          <input type="checkbox" checked={value === true} onChange={(e) => onSet(e.target.checked)} />
        ) : decl.type === 'select' ? (
          <select
            value={selectedVal}
            onChange={(e) => {
              const val = e.target.value;
              setSelectedVal(val);
              onSet(val);
            }}
          >
            {selectOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        ) : decl.multiline ? (
          <textarea value={draft} rows={3} onChange={(e) => setDraft(e.target.value)} onBlur={commit} />
        ) : (
          <input
            type={decl.type === 'number' ? 'number' : 'text'}
            value={draft}
            min={decl.min}
            max={decl.max}
            step={decl.step}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            }}
          />
        )}
        {isAudio && audioStatus !== 'checking' && audioStatus !== 'named' && (
          <>
            <button type="button" onClick={() => void requestAudioNames()} disabled={audioStatus === 'requesting'}>
              {audioStatus === 'requesting' ? t('正在读取麦克风设备名称…') : t('访问麦克风以读取设备名称')}
            </button>
            {audioStatus === 'failed' && <span role="alert">{t('无法读取麦克风设备名称，请重试。')}</span>}
          </>
        )}
      </span>

      <span className="plg-param-tail">
        {decl.type === 'number' && (decl.min !== undefined || decl.max !== undefined) && (
          <span className="plg-param-range">
            {(decl.min ?? '-∞')}–{(decl.max ?? '∞')}
          </span>
        )}
        {dirty && (
          <button className="plg-reset" onClick={() => { onSet(null); setSelectedVal(String(decl.default ?? '')); }} title={'恢复默认：' + String(decl.default)}>
            恢复默认
          </button>
        )}
      </span>
    </div>
  );
}
