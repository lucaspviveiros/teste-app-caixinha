import React, { useEffect, useState } from 'react';
import { Check, Copy, Download, Image as ImageIcon, X } from 'lucide-react';
import { formatBRL, formatMonthTitle } from '../lib/formatters';

import { ComputedMonthTotals } from '../types/caixinha';

interface BalanceImageModalProps {
  open: boolean;
  onClose: () => void;
  caixinhaName: string;
  finalBalance: number;
  initialBalance: number;
  latestMonthKey: string;
  latestMonthTotals?: ComputedMonthTotals;
  focusedMonthKey: string;
  focusedMonthTotals?: ComputedMonthTotals;
  activeMembersCount: number;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderBalanceCardDataUrl(params: {
  caixinhaName: string;
  referenceMonthKey: string;
  mainBalance: number;
  mainLabel: string;
  previousBalance: number;
  initialBalance: number;
  monthNet: number;
  monthArrecadado: number;
  monthGastos: number;
  activeMembersCount: number;
}): string {
  const width = 1200;
  const height = 700;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  // Background gradient
  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, '#020617');
  bg.addColorStop(1, '#0f172a');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Subtle ambient glow top-right
  const glow = ctx.createRadialGradient(980, 120, 20, 980, 120, 460);
  glow.addColorStop(0, 'rgba(16, 185, 129, 0.14)');
  glow.addColorStop(1, 'rgba(16, 185, 129, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  // Outer card frame
  drawRoundedRect(ctx, 40, 40, width - 80, height - 80, 24);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#1e293b';
  ctx.stroke();

  // Top emerald accent bar inside card
  ctx.save();
  drawRoundedRect(ctx, 40, 40, width - 80, height - 80, 24);
  ctx.clip();
  ctx.fillStyle = '#10b981';
  ctx.fillRect(40, 40, width - 80, 8);
  ctx.restore();

  // Header left: Title & subtitle
  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 34px "Plus Jakarta Sans", "DM Sans", sans-serif';
  ctx.fillText(params.caixinhaName || 'Caixinha Oeste RJ4', 84, 114);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '500 20px "DM Sans", sans-serif';
  ctx.fillText('Demonstrativo de Saldo da Conta', 84, 148);

  // Header right: Reference month badge
  const refText = `Referência: ${formatMonthTitle(params.referenceMonthKey)}`;
  ctx.font = '600 18px "DM Sans", sans-serif';
  const refMetrics = ctx.measureText(refText);
  const badgeW = refMetrics.width + 36;
  const badgeX = width - 84 - badgeW;
  drawRoundedRect(ctx, badgeX, 88, badgeW, 44, 12);
  ctx.fillStyle = '#064e3b';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#10b981';
  ctx.stroke();

  ctx.fillStyle = '#a7f3d0';
  ctx.fillText(refText, badgeX + 18, 116);

  // Divider
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(84, 178);
  ctx.lineTo(width - 84, 178);
  ctx.stroke();

  // Hero balance box
  drawRoundedRect(ctx, 84, 204, width - 168, 196, 18);
  ctx.fillStyle = '#020617';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(16, 185, 129, 0.35)';
  ctx.stroke();

  ctx.fillStyle = '#94a3b8';
  ctx.font = '600 18px "DM Sans", sans-serif';
  ctx.fillText(params.mainLabel.toUpperCase(), 116, 250);

  ctx.fillStyle = '#34d399';
  ctx.font = '700 68px "JetBrains Mono", monospace';
  ctx.fillText(formatBRL(params.mainBalance), 116, 330);

  ctx.fillStyle = '#64748b';
  ctx.font = '500 18px "DM Sans", sans-serif';
  ctx.fillText(
    `Saldo anterior: ${formatBRL(params.previousBalance)}   ·   Saldo inicial da conta: ${formatBRL(params.initialBalance)}`,
    116,
    372
  );

  // 3-Column Month Breakdown Cards
  const cardGap = 20;
  const totalRowW = width - 168;
  const subCardW = (totalRowW - cardGap * 2) / 3;
  const subCardY = 426;
  const subCardH = 148;

  const cards = [
    {
      label: `Saldo do Mês (${formatMonthTitle(params.referenceMonthKey)})`,
      value:
        params.monthNet >= 0 ? `+${formatBRL(params.monthNet)}` : formatBRL(params.monthNet),
      color: params.monthNet >= 0 ? '#34d399' : '#fb7185',
      sub: 'Entradas menos gastos',
    },
    {
      label: 'Arrecadado no Mês',
      value: formatBRL(params.monthArrecadado),
      color: '#f8fafc',
      sub: 'Doações, extras e juros',
    },
    {
      label: 'Gastos no Mês',
      value: formatBRL(params.monthGastos),
      color: '#fb7185',
      sub: 'Total de saídas lançadas',
    },
  ];

  cards.forEach((item, idx) => {
    const cx = 84 + idx * (subCardW + cardGap);
    drawRoundedRect(ctx, cx, subCardY, subCardW, subCardH, 16);
    ctx.fillStyle = '#091122';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#1e293b';
    ctx.stroke();

    ctx.fillStyle = '#94a3b8';
    ctx.font = '500 16px "DM Sans", sans-serif';
    ctx.fillText(item.label, cx + 22, subCardY + 38);

    ctx.fillStyle = item.color;
    ctx.font = '700 32px "JetBrains Mono", monospace';
    ctx.fillText(item.value, cx + 22, subCardY + 90);

    ctx.fillStyle = '#64748b';
    ctx.font = '400 15px "DM Sans", sans-serif';
    ctx.fillText(item.sub, cx + 22, subCardY + 124);
  });

  // Footer inside card
  const nowStr = new Date().toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  ctx.fillStyle = '#64748b';
  ctx.font = '500 16px "DM Sans", sans-serif';
  ctx.fillText(
    `${params.activeMembersCount} integrantes ativos   ·   Gerado em ${nowStr}`,
    84,
    622
  );

  const credit = 'App criado por Viveiros';
  const creditW = ctx.measureText(credit).width;
  ctx.fillStyle = '#94a3b8';
  ctx.fillText(credit, width - 84 - creditW, 622);

  return canvas.toDataURL('image/png');
}

export const BalanceImageModal: React.FC<BalanceImageModalProps> = ({
  open,
  onClose,
  caixinhaName,
  finalBalance,
  initialBalance,
  latestMonthKey,
  latestMonthTotals,
  focusedMonthKey,
  focusedMonthTotals,
  activeMembersCount,
}) => {
  const [mode, setMode] = useState<'final' | 'month'>('final');
  const [imageUrl, setImageUrl] = useState('');
  const [copied, setCopied] = useState(false);

  const hasSeparateSelectedMonth = focusedMonthKey !== latestMonthKey;

  useEffect(() => {
    if (!open) return;
    setCopied(false);
    const useFinal = mode === 'final' || !hasSeparateSelectedMonth;
    const activeTotals = useFinal ? latestMonthTotals : focusedMonthTotals;
    const url = renderBalanceCardDataUrl({
      caixinhaName,
      referenceMonthKey: useFinal ? latestMonthKey : focusedMonthKey,
      mainBalance: useFinal ? finalBalance : (focusedMonthTotals?.currentBalance ?? finalBalance),
      mainLabel: useFinal
        ? 'Saldo Final da Conta'
        : `Saldo em ${formatMonthTitle(focusedMonthKey)}`,
      previousBalance: activeTotals?.previousBalance ?? initialBalance,
      initialBalance,
      monthNet: activeTotals?.netResult ?? 0,
      monthArrecadado: activeTotals?.totalArrecadacao ?? 0,
      monthGastos: activeTotals?.totalGastos ?? 0,
      activeMembersCount,
    });
    setImageUrl(url);
  }, [
    open,
    mode,
    hasSeparateSelectedMonth,
    caixinhaName,
    finalBalance,
    initialBalance,
    latestMonthKey,
    latestMonthTotals,
    focusedMonthKey,
    focusedMonthTotals,
    activeMembersCount,
  ]);

  if (!open) return null;

  const handleDownload = () => {
    if (!imageUrl) return;
    const link = document.createElement('a');
    const suffix = mode === 'final' ? latestMonthKey : focusedMonthKey;
    link.href = imageUrl;
    link.download = `caixinha_saldo_final_${suffix}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleCopy = async () => {
    if (!imageUrl || !navigator.clipboard || typeof ClipboardItem === 'undefined') return;
    try {
      const res = await fetch(imageUrl);
      const blob = await res.blob();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // Ignore if clipboard image write is blocked by browser permissions
    }
  };

  const canCopyImage =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.clipboard) &&
    typeof ClipboardItem !== 'undefined';

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl bg-slate-900 border border-slate-800 rounded-xl shadow-2xl overflow-hidden text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <ImageIcon className="w-4 h-4 text-emerald-400" />
            <div>
              <h3 className="text-base font-semibold text-slate-100">
                Imagem do Saldo Final da Conta
              </h3>
              <p className="text-xs text-slate-400">
                Visualize e baixe o comprovante gráfico em PNG para compartilhar.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-100 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {hasSeparateSelectedMonth && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setMode('final')}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                  mode === 'final'
                    ? 'bg-emerald-600 border-emerald-500 text-white'
                    : 'bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-800'
                }`}
              >
                Saldo Final da Conta ({formatMonthTitle(latestMonthKey)})
              </button>
              <button
                type="button"
                onClick={() => setMode('month')}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                  mode === 'month'
                    ? 'bg-emerald-600 border-emerald-500 text-white'
                    : 'bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-800'
                }`}
              >
                Mês Selecionado ({formatMonthTitle(focusedMonthKey)})
              </button>
            </div>
          )}

          <div className="bg-slate-950 border border-slate-800 rounded-xl overflow-hidden">
            {imageUrl ? (
              <img
                src={imageUrl}
                alt="Imagem do saldo final da conta"
                className="w-full h-auto block"
              />
            ) : (
              <div className="p-12 text-center text-xs text-slate-400">Gerando imagem...</div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-300 bg-slate-800 border border-slate-700 rounded-lg hover:bg-slate-700"
            >
              Fechar
            </button>
            {canCopyImage && (
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-200 bg-slate-800 border border-slate-700 rounded-lg hover:bg-slate-700"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                    Copiada!
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Copiar Imagem
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={handleDownload}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-emerald-600 rounded-lg hover:bg-emerald-500"
            >
              <Download className="w-3.5 h-3.5" />
              Baixar Imagem (PNG)
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
