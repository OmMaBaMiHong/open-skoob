import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight, X } from 'lucide-react';

const CONTACT_SHEET = '/site/works/reading-income-gallery.png';
const SHEET_WIDTH = 1472;
const SHEET_HEIGHT = 800;
const CASES = [
  { label: '11.30 每日收益', value: '¥2,639.66', crop: [105, 67, 314, 341] },
  { label: '03.29 每日收益', value: '¥102.70', crop: [426, 67, 242, 340] },
  { label: '02.08 每日收益', value: '¥4,920.24', crop: [675, 67, 464, 340] },
  { label: '04.19 每日收益', value: '¥1,042.80', image: '/site/works/reading-income-reference.png' },
  { label: '阅读与互动收益', value: '¥4.70 累计', crop: [370, 414, 167, 336] },
  { label: '09月稿费', value: '¥29,314.44', crop: [545, 413, 254, 338] },
  { label: '阅读收益趋势', value: '¥3,445.24 累计', crop: [814, 414, 165, 336] },
  { label: '听读与互动趋势', value: '¥89.09 累计', crop: [988, 414, 331, 337] },
] as const;

function EarningsImage({ item }: { item: typeof CASES[number] }) {
  if ('image' in item) return <img className="sw-income-image" src={item.image} alt={item.label} width={868} height={1024} />;
  const [x, y, width, height] = item.crop;
  return <span className="sw-income-crop" role="img" aria-label={item.label} style={{ aspectRatio: width / height, '--income-aspect': width / height } as CSSProperties}>
    <img alt="" src={CONTACT_SHEET} width={SHEET_WIDTH} height={SHEET_HEIGHT} style={{
      width: `${SHEET_WIDTH / width * 100}%`, left: `${-x / width * 100}%`, top: `${-y / height * 100}%`,
    }} />
  </span>;
}

export function ReadingIncomeGallery() {
  const [active, setActive] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);

  function open(index: number) {
    setActive(index);
    dialog.current?.showModal();
  }

  function step(direction: number) {
    setActive(index => (index + direction + CASES.length) % CASES.length);
  }

  useEffect(() => {
    const node = dialog.current;
    return () => node?.close();
  }, []);

  return <div className="sw-income-gallery">
    <div className="sw-income-grid">
      {CASES.map((item, index) => <button type="button" key={item.label} onClick={() => open(index)} aria-label={`放大${item.label} ${item.value}`}>
        <span className="sw-income-thumb"><EarningsImage item={item} /></span><span>{item.label}</span><strong>{item.value}</strong>
      </button>)}
    </div>
    <p>外部收益参考图 · 数字取自截图。 <a href="https://image.baidu.com/search/index?tn=baiduimage&word=%E7%95%AA%E8%8C%84%E6%94%B6%E7%9B%8A%E6%88%AA%E5%9B%BE" target="_blank" rel="noreferrer">百度图片 <ArrowUpRight size={12} /></a></p>
    <dialog ref={dialog} className="sw-income-dialog" aria-labelledby="sw-income-dialog-title" onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }} onKeyDown={event => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        step(event.key === 'ArrowLeft' ? -1 : 1);
      }
    }}>
      <div>
        <header><h3 id="sw-income-dialog-title">{CASES[active].label}</h3><button type="button" aria-label="关闭收益截图" onClick={() => dialog.current?.close()}><X size={21} /></button></header>
        <div className="sw-income-expanded"><EarningsImage item={CASES[active]} /></div>
        <footer><button type="button" aria-label="上一张收益截图" onClick={() => step(-1)}><ChevronLeft size={21} /></button><span>{active + 1} / {CASES.length}</span><button type="button" aria-label="下一张收益截图" onClick={() => step(1)}><ChevronRight size={21} /></button></footer>
      </div>
    </dialog>
  </div>;
}
