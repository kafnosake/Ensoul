import React from 'react';
import { copyText } from '../../src/renderer/ui/clipboard';
import { errText } from '../../src/renderer/panel/chat/outboxEdit';
import { useCollectionScope } from './collections';
import {
  CARD_LABELS, cardInstruction, cardMessage, cardTitle, deleteCard, newCard, newCardId, readCards, saveCard,
  type CardKind, type CharacterAsset, type CharacterCard, type GalleryCard, type StyleCard,
} from './cards';

interface Props {
  kind: CardKind;
  panelId: string;
  workspace: string;
  workflows: string[];
  onApply: (card: GalleryCard) => void;
}

const assetKinds: Record<string, string> = {
  lora: 'LoRA', ref: '参考图', image: '印象图', text: '设定资料', model: '3D 模型', audio: '声音样本', file: '其他文件',
};

const assetTitle = (asset: CharacterAsset) => asset.label || (Object.hasOwn(assetKinds, asset.kind)
  ? cardMessage(assetKinds[asset.kind]) : asset.kind || cardMessage('角色资料'));

interface TextFieldProps {
  label: string;
  value?: string | number;
  change: (value: string) => void;
  multiline?: boolean;
  placeholder?: string;
  type?: string;
  step?: string;
}

function TextField({ label, value, change, multiline, placeholder, type, step }: TextFieldProps) {
  return <label className='cm-card-field'>
    {cardMessage(label)}
    {multiline
      ? <textarea rows={3} value={value ?? ''} placeholder={placeholder && cardMessage(placeholder)} onChange={e => change(e.target.value)} />
      : <input type={type || 'text'} step={step} value={value ?? ''} placeholder={placeholder && cardMessage(placeholder)} onChange={e => change(e.target.value)} />}
  </label>;
}

function WorkflowField({ value, change, workflows }: { value?: string; change: (name: string) => void; workflows: string[] }) {
  const list = React.useId();
  return <label className='cm-card-field'>{cardMessage('工作流')}
    <input value={value || ''} list={list} onChange={e => change(e.target.value)} placeholder={cardMessage('输入或选择工作流名称')} />
    <datalist id={list}>{workflows.map(name => <option key={name} value={name} />)}</datalist>
  </label>;
}

function StyleFields({ card, change }: { card: StyleCard; change: (card: StyleCard) => void }) {
  const params = (value: StyleCard['params']) => change({ ...card, params: { ...card.params, ...value } });
  return <>
    <TextField label='取景与风格说明' multiline value={card.stylePrompt} change={stylePrompt => change({ ...card, stylePrompt })} />
    <TextField label='默认提示词' multiline value={card.defaultPrompt} change={defaultPrompt => change({ ...card, defaultPrompt })} />
    <TextField label='负向提示词' multiline value={card.negativePrompt} change={negativePrompt => change({ ...card, negativePrompt })} />
    <TextField label='示例图片路径' value={card.image} placeholder='工作区相对路径' change={image => change({ ...card, image })} />
    <details className='cm-card-params'>
      <summary>{cardMessage('出图参数')}</summary>
      <div className='cm-card-input-grid'>
        <TextField label='尺寸' value={card.params?.size} placeholder='宽 × 高' change={size => params({ size })} />
        <TextField label='步数' type='number' value={card.params?.steps} change={steps => params({ steps: steps ? Number(steps) : undefined })} />
        <TextField label='CFG' type='number' step='any' value={card.params?.cfg} change={cfg => params({ cfg: cfg ? Number(cfg) : undefined })} />
        <TextField label='模型文件名' value={card.params?.model} change={model => params({ model })} />
      </div>
    </details>
  </>;
}

function CharacterFields({ card, change }: { card: CharacterCard; change: (card: CharacterCard) => void }) {
  const assets = card.assets || [];
  const kinds = React.useId();
  const setAsset = (index: number, changes: Partial<CharacterAsset>) => change({ ...card,
    assets: assets.map((item, i) => i === index ? { ...item, ...changes } : item),
  });
  return <>
    <TextField label='别名' value={card.aliases?.join('，')} placeholder='用逗号分隔'
      change={value => change({ ...card, aliases: value.split(/[,，、\n]/) })} />
    <TextField label='备注' multiline value={card.note} change={note => change({ ...card, note })} />
    <datalist id={kinds}>{Object.entries(assetKinds).map(([kind, label]) => <option key={kind} value={kind}>{cardMessage(label)}</option>)}</datalist>
    <div className='cm-card-bar'>
      <strong>{cardMessage('角色资料')}</strong>
      <button type='button' className='cm-btn' onClick={() => change({ ...card, assets: [...assets, { id: newCardId(), kind: 'ref' }] })}>{cardMessage('添加资料')}</button>
    </div>
    {assets.map((asset, i) => <fieldset className='cm-card-asset' key={asset.id}>
      <legend>{assetTitle(asset)}</legend>
      <div className='cm-card-input-grid'>
        <label className='cm-card-field'>{cardMessage('资料类型')}
          <input value={asset.kind} list={kinds} onChange={e => setAsset(i, { kind: e.target.value })} />
        </label>
        <TextField label='资料名称' value={asset.label} change={label => setAsset(i, { label })} />
      </div>
      {asset.kind === 'lora' ? <div className='cm-card-input-grid'>
        <TextField label='LoRA 文件名' value={asset.name} change={name => setAsset(i, { name })} />
        <TextField label='强度' type='number' step='any' value={asset.strength} placeholder='1'
          change={strength => setAsset(i, { strength: strength === '' ? undefined : Number(strength) })} />
      </div> : <>
        {asset.kind !== 'text' && <TextField label='资料路径' value={asset.path} placeholder='工作区相对路径' change={path => setAsset(i, { path })} />}
        <TextField label='资料正文' multiline value={asset.body} change={body => setAsset(i, { body })} />
      </>}
      <button type='button' className='cm-btn cm-danger' onClick={() => change({ ...card, assets: assets.filter((_, index) => index !== i) })}>{cardMessage('移除资料')}</button>
    </fieldset>)}
  </>;
}

export function CardPanel({ kind, workspace, panelId, workflows, onApply }: Props) {
  const label = { name: cardMessage(CARD_LABELS[kind]) };
  const current = useCollectionScope(workspace);
  const request = React.useRef(0);
  const pending = React.useRef(false);
  const [cards, setCards] = React.useState<GalleryCard[]>([]);
  const [loaded, setLoaded] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [status, setStatus] = React.useState('');
  const [draft, setDraft] = React.useState<GalleryCard>();
  const [original, setOriginal] = React.useState<GalleryCard>();
  const [confirm, setConfirm] = React.useState('');

  const reload = React.useCallback(async () => {
    const id = ++request.current;
    setError('');
    try {
      const rows = await readCards(kind, panelId, workspace);
      if (current() && id === request.current) setCards(rows);
    } catch (failure) {
      if (current() && id === request.current) setError(errText(failure));
    } finally {
      if (current() && id === request.current) setLoaded(true);
    }
  }, [current, kind, panelId, workspace]);

  React.useEffect(() => { void reload(); }, [reload]);

  const mutate = async (operation: () => Promise<GalleryCard[]>, saved: string) => {
    if (pending.current) return;
    pending.current = true;
    ++request.current;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const rows = await operation();
      if (!current()) return;
      setCards(rows);
      setLoaded(true);
      setDraft(undefined);
      setOriginal(undefined);
      setConfirm('');
      setStatus(saved);
    } catch (failure) {
      if (current()) setError(errText(failure));
    } finally {
      pending.current = false;
      if (current()) setBusy(false);
    }
  };

  const open = (card?: GalleryCard) => {
    setOriginal(card);
    setDraft(card || newCard(kind));
    setConfirm('');
    setStatus('');
  };

  const copy = async (card: GalleryCard) => {
    const copied = await copyText(cardInstruction(card));
    if (current()) setStatus(cardMessage(copied ? '已复制出图指令' : '复制失败，请检查剪贴板权限'));
  };

  return <div className='cm-body cm-card-page'>
    <div className='cm-card-bar'>
      <button className='cm-btn cm-primary' disabled={busy} onClick={() => open()}>{cardMessage('新建{name}', label)}</button>
      <button className='cm-btn' disabled={busy} onClick={() => { setStatus(''); void reload(); }}>{cardMessage('重新加载')}</button>
      {status && <span className='cm-note' role='status'>{status}</span>}
    </div>
    {error && <div className='cm-note cm-warn' role='alert'>{error}</div>}
    {draft && <form className='cm-card-form' onSubmit={e => { e.preventDefault(); void mutate(() => saveCard(kind, panelId, workspace, draft, original), cardMessage('已保存{name}', label)); }}>
      <fieldset disabled={busy} className='cm-card-fields'>
        <legend>{cardMessage(original ? '编辑{name}' : '新建{name}', label)}</legend>
        <div className='cm-card-input-grid'>
          <TextField label='名称' value={cardTitle(draft)} change={title => setDraft('name' in draft ? { ...draft, name: title } : { ...draft, title })} />
          <WorkflowField value={draft.workflow} workflows={workflows} change={workflow => setDraft({ ...draft, workflow })} />
        </div>
        {'name' in draft ? <CharacterFields card={draft} change={setDraft} /> : <StyleFields card={draft} change={setDraft} />}
        <div className='cm-card-bar'>
          <button className='cm-btn cm-primary' type='submit'>{cardMessage('保存')}</button>
          <button className='cm-btn' type='button' onClick={() => setDraft(undefined)}>{cardMessage('取消编辑')}</button>
        </div>
      </fieldset>
    </form>}
    {!loaded && <div className='cm-note'>{cardMessage('正在加载{name}…', label)}</div>}
    {loaded && !error && !cards.length && !draft && <div className='cm-card-empty'>{cardMessage('还没有{name}', label)}</div>}
    <div className='cm-card-grid'>
      {cards.map(card => <article className='cm-card-item' key={card.id}>
        <h3>{cardTitle(card)}</h3>
        <div className='cm-card-summary'>
          {card.workflow && <div>{card.workflow}</div>}
          {'name' in card ? <>
            {!!card.aliases?.filter(Boolean).length && <div>{card.aliases.filter(Boolean).join(' / ')}</div>}
            {!!card.assets?.length && <div>{card.assets.map(assetTitle).join(' · ')}</div>}
            {card.note && <div>{card.note}</div>}
          </> : <div>{card.stylePrompt || card.defaultPrompt || card.image}</div>}
        </div>
        <div className='cm-card-bar'>
          <button className='cm-btn cm-primary' disabled={busy} onClick={() => onApply(card)}>{cardMessage('应用到出图')}</button>
          <button className='cm-btn' onClick={() => void copy(card)}>{cardMessage('复制指令')}</button>
          <button className='cm-btn' disabled={busy} onClick={() => open(card)}>{cardMessage('编辑')}</button>
          <button className='cm-btn cm-danger' disabled={busy} onClick={() => setConfirm(card.id)}>{cardMessage('删除')}</button>
        </div>
        {confirm === card.id && <div className='cm-card-bar' role='group' aria-label={cardMessage('删除 {name}', { name: cardTitle(card) })}>
          <span>{cardMessage('删除这张卡片？')}</span>
          <button className='cm-btn cm-danger' disabled={busy} onClick={() => void mutate(() => deleteCard(kind, panelId, workspace, card), cardMessage('已删除{name}', label))}>{cardMessage('确认删除')}</button>
          <button className='cm-btn' onClick={() => setConfirm('')}>{cardMessage('取消')}</button>
        </div>}
      </article>)}
    </div>
  </div>;
}
