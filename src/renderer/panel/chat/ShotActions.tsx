import React from 'react';
import { t } from '../../core/i18n';
import { IconHeart } from '../../ui/icons';
import { isFavorite, toggleFavorite } from './shot-store';

/** 对话中图片的收藏入口。 */
export function ShotActions({ path, workspace }: { path: string; workspace: string }) {
  const [fav, setFav] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState('');
  React.useEffect(() => { setNote(''); }, [path, workspace]);

  // 收藏状态：进组件时读一次（一张图一个组件，很便宜）
  React.useEffect(() => {
    let alive = true;
    void isFavorite(path).then((on) => {
      if (alive) setFav(on);
    });
    return () => {
      alive = false;
    };
  }, [path]);

  const toggleFav = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    try {
      const r = await toggleFavorite(path);
      if (!r.ok) {
        setNote('收藏失败' + (r.error ? '：' + r.error : ''));
        return;
      }
      setFav(r.fav);
      setNote(r.fav ? '已收藏到作品墙' : '已取消收藏');
      window.setTimeout(() => setNote(''), 1800);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="msg-shot-acts" onClick={(e) => e.stopPropagation()}>
        <button
          className={'msg-shot-act-btn msg-shot-act-fav' + (fav ? ' is-on' : '')}
          title={fav ? t('取消收藏') : t('收藏到作品墙')}
          onClick={(e) => void toggleFav(e)}
        >
          <IconHeart filled={fav} />
        </button>
      </div>

      {note && <span className="msg-shot-act-note">{note}</span>}

    </>
  );
}
