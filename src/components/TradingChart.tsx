/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import { CoinDetail, Position } from '../types';
import { createChart, CandlestickSeries, LineSeries, HistogramSeries, createSeriesMarkers, IChartApi, ColorType, LineStyle } from 'lightweight-charts';
import { calculateEMA, calculateVWAP, calculateSuperTrend } from '../utils/indicators';
import { formatPrice } from '../utils/format';
import { Sliders, Activity, Disc, Target, Box } from 'lucide-react';

interface TradingChartProps {
  coin: CoinDetail;
  activePosition: Position | undefined;
}

export default function TradingChart({ coin, activePosition }: TradingChartProps) {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const rsiContainerRef = useRef<HTMLDivElement>(null);
  const macdContainerRef = useRef<HTMLDivElement>(null);

  const [indicatorToggle, setIndicatorToggle] = useState({
    emas: true,
    vwap: true,
    superTrend: true,
    fibonacci: true,
    sr: true,
    vcb: true,
    orderBlock: true,
  });

  useEffect(() => {
    if (!chartContainerRef.current || coin.candles.length === 0) return;

    const chartContainer = chartContainerRef.current;
    
    // 1. Core Candlestick Chart initialization
    const mainChart = createChart(chartContainer, {
      layout: {
        background: { type: ColorType.Solid, color: '#090d16' },
        textColor: '#9ca3af',
      },
      grid: {
        vertLines: { color: 'rgba(31, 41, 55, 0.3)' },
        horzLines: { color: 'rgba(31, 41, 55, 0.3)' },
      },
      width: chartContainer.clientWidth,
      height: 340,
      timeScale: {
        borderColor: '#1f2937',
        timeVisible: true,
        secondsVisible: false,
      },
    }) as any;

    // Add Candlestick series
    const candlestickSeries = mainChart.addSeries(CandlestickSeries, {
      upColor: '#10b981',
      downColor: '#ef4444',
      borderVisible: false,
      wickUpColor: '#10b981',
      wickDownColor: '#ef4444',
    });

    // Prepare candles
    const formattedCandles = coin.candles.map(c => ({
      time: c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    candlestickSeries.setData(formattedCandles);

    // 2. EMAs Overlay lines
    const closes = coin.candles.map(c => c.close);
    const times = coin.candles.map(c => c.time);

    let ema9Series: any = null;
    let ema55Series: any = null;
    let ema200Series: any = null;

    if (indicatorToggle.emas && closes.length >= 200) {
      const ema9 = calculateEMA(closes, 9);
      const ema55 = calculateEMA(closes, 55);
      const ema200 = calculateEMA(closes, 200);

      ema9Series = mainChart.addSeries(LineSeries, { color: '#3b82f6', width: 1.5, title: 'EMA 9' });
      ema9Series.setData(times.map((t, i) => ({ time: t, value: ema9[i] })));

      ema55Series = mainChart.addSeries(LineSeries, { color: '#f97316', width: 1.5, title: 'EMA 55' });
      ema55Series.setData(times.map((t, i) => ({ time: t, value: ema55[i] })));

      ema200Series = mainChart.addSeries(LineSeries, { color: '#a855f7', width: 2, title: 'EMA 200' });
      ema200Series.setData(times.map((t, i) => ({ time: t, value: ema200[i] })));
    }

    // 3. VWAP Overlay
    let vwapSeries: any = null;
    if (indicatorToggle.vwap) {
      const highs = coin.candles.map(c => c.high);
      const lows = coin.candles.map(c => c.low);
      const volumes = coin.candles.map(c => c.volume);
      const vwap = calculateVWAP(highs, lows, closes, volumes);

      vwapSeries = mainChart.addSeries(LineSeries, {
        color: '#14b8a6',
        width: 1,
        lineStyle: LineStyle.Dashed,
        title: 'VWAP'
      });
      vwapSeries.setData(times.map((t, i) => ({ time: t, value: vwap[i] })));
    }

    // 4. Supertrend line
    let supertrendLineSeries: any = null;
    if (indicatorToggle.superTrend) {
      const highs = coin.candles.map(c => c.high);
      const lows = coin.candles.map(c => c.low);
      const st = calculateSuperTrend(highs, lows, closes, 10, 3.0);

      supertrendLineSeries = mainChart.addSeries(LineSeries, {
        color: coin.indicators.superTrend.direction === 'uptrend' ? '#10b981' : '#ef4444',
        width: 1.5,
        title: 'SuperTrend'
      });
      supertrendLineSeries.setData(times.map((t, i) => ({ time: t, value: st.value[i] })));
    }

    // 5. Annotations Arrows for Crossovers & Active Entry Signal
    const markers: any[] = [];
    for (let i = 55; i < coin.candles.length; i++) {
      const prevFast = calculateEMA(closes.slice(0, i), 9).pop() || 0;
      const prevSlow = calculateEMA(closes.slice(0, i), 55).pop() || 0;
      const currFast = calculateEMA(closes.slice(0, i + 1), 9).pop() || 0;
      const currSlow = calculateEMA(closes.slice(0, i + 1), 55).pop() || 0;

      if (prevFast <= prevSlow && currFast > currSlow) {
        markers.push({
          time: times[i],
          position: 'belowBar',
          color: '#10b981',
          shape: 'arrowUp',
          text: 'EMA Cross LONG',
        });
      } else if (prevFast >= prevSlow && currFast < currSlow) {
        markers.push({
          time: times[i],
          position: 'aboveBar',
          color: '#ef4444',
          shape: 'arrowDown',
          text: 'EMA Cross SHORT',
        });
      }
    }

    if (activePosition) {
      const activePosTimeSecs = Math.floor(new Date(activePosition.timeOpen).getTime() / 1000);
      let closestTime = times[0];
      let minDiff = Infinity;
      for (const t of times) {
        const diff = Math.abs((t as number) - activePosTimeSecs);
        if (diff < minDiff) {
          minDiff = diff;
          closestTime = t;
        }
      }
      
      const isLong = activePosition.direction === 'LONG';
      const stratLabel = 
        activePosition.strategy === 'ORDER_BLOCK' ? 'ORDER BLOCK' :
        activePosition.strategy === 'RANGE_REGIME_V1' || activePosition.strategy === 'RANGE_REGIME' ? 'RANGE REGIME' :
        activePosition.strategy === 'COIL_BREAKOUT' || activePosition.strategy === 'VCB' || activePosition.strategy === 'VOLATILITY_COMPRESSION' ? 'VCB' :
        activePosition.strategy === 'MULTICOIN_SCALPER_PRO' ? 'SCALPER PRO' :
        activePosition.strategy === 'DELTA_CLIMAX' ? 'CLIMAX' :
        activePosition.strategy === 'VOLATILITY_COMPRESSION' ? 'VCB' :
        activePosition.strategy === 'TREND_PULLBACK' ? 'PULLBACK' :
        activePosition.strategy === 'LIQUIDITY_SWEEP_REVERSAL' ? 'LSR' :
        activePosition.strategy === 'SMC_LIQUIDITY' || activePosition.strategy === 'SMC_LIQUIDITY_SWEEP' ? 'SMC' :
        activePosition.strategy === 'BINANCE_COMPOSITE' ? '10-GATE' :
        (activePosition.strategy ? activePosition.strategy.replace(/_/g, ' ') : 'ENTRY');
      markers.push({
        time: closestTime,
        position: isLong ? 'belowBar' : 'aboveBar',
        color: isLong ? '#3b82f6' : '#ef4444',
        shape: isLong ? 'arrowUp' : 'arrowDown',
        text: `🚀 [${stratLabel}] ${activePosition.direction}`,
        size: 2,
      });
    }

    createSeriesMarkers(candlestickSeries, markers);

    // 6. Fibonacci and S/R Horizontal Price lines
    if (indicatorToggle.fibonacci && coin.indicators.fib.levels['0.618']) {
      const fibLevels = coin.indicators.fib.levels;
      Object.entries(fibLevels).forEach(([levelKey, price]) => {
        candlestickSeries.createPriceLine({
          price,
          color: 'rgba(99, 102, 241, 0.4)',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: `Fib ${parseFloat(levelKey) * 100}%`,
        });
      });
    }

    if (indicatorToggle.sr) {
      const supports = coin.indicators.supportResistance.supports;
      const resistances = coin.indicators.supportResistance.resistances;

      supports.forEach((sup) => {
        candlestickSeries.createPriceLine({
          price: sup,
          color: 'rgba(16, 185, 129, 0.45)',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: 'SUP',
        });
      });

      resistances.forEach((res) => {
        candlestickSeries.createPriceLine({
          price: res,
          color: 'rgba(239, 68, 68, 0.45)',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: 'RES',
        });
      });
    }

    // 7. VCB Compression Zone (Upper & Lower Boundary Rectangle)
    if (indicatorToggle.vcb && coin.vcb && coin.vcb.windowHigh > 0 && coin.vcb.windowLow > 0) {
      candlestickSeries.createPriceLine({
        price: coin.vcb.windowHigh,
        color: '#f59e0b',
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: 'Upper Boundary (H_comp)',
      });

      candlestickSeries.createPriceLine({
        price: coin.vcb.windowLow,
        color: '#f59e0b',
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: 'Lower Boundary (L_comp)',
      });
    }

    // 8. Active positions & VCB Setup Levels (Entry, SL, TP1, TP2, TP3)
    const tradeSetup = activePosition ? {
      direction: activePosition.direction,
      entry: activePosition.entryPrice,
      sl: activePosition.sl,
      tp1: activePosition.tp1,
      tp2: activePosition.tp2,
      tp3: activePosition.tp3,
      trailingStop: activePosition.trailingStop,
      isLive: true,
    } : (coin.vcb?.breakout ? {
      direction: coin.vcb.breakout.direction,
      entry: coin.vcb.breakout.entryPrice,
      sl: coin.vcb.breakout.sl,
      tp1: coin.vcb.breakout.tp1,
      tp2: coin.vcb.breakout.tp2,
      tp3: coin.vcb.breakout.tp3,
      trailingStop: null,
      isLive: false,
    } : (coin.orderBlockSignal && (coin.orderBlockSignal.finalDecision === 'EXECUTE' || coin.orderBlockSignal.setupStatus === 'VALID') ? {
      direction: coin.orderBlockSignal.direction,
      entry: coin.orderBlockSignal.entryPrice,
      sl: coin.orderBlockSignal.stopLossPrice,
      tp1: coin.orderBlockSignal.targetPrice,
      tp2: coin.orderBlockSignal.tp2 || 0,
      tp3: coin.orderBlockSignal.tp3 || 0,
      trailingStop: null,
      isLive: false,
    } : (coin.sl && coin.tp1 ? {
      direction: (coin.direction === 'SHORT' ? 'SHORT' : 'LONG') as 'LONG' | 'SHORT',
      entry: coin.price,
      sl: coin.sl,
      tp1: coin.tp1,
      tp2: coin.tp2 || 0,
      tp3: coin.tp3 || 0,
      trailingStop: null,
      isLive: false,
    } : null)));

    if (tradeSetup) {
      const isLong = tradeSetup.direction === 'LONG';
      const entryTitle = isLong ? 'Entry_long' : 'Entry_short';
      const slTitle = isLong 
        ? 'SL_long (min(L_comp, L_break) - buffer)' 
        : 'SL_short (max(H_comp, H_break) + buffer)';
      const tp1Title = isLong ? 'TP1_long (+2R)' : 'TP1_short (-2R)';
      const tp2Title = isLong ? 'TP2_long (+3R / Structure)' : 'TP2_short (-3R / Structure)';

      // Entry Price
      candlestickSeries.createPriceLine({
        price: tradeSetup.entry,
        color: '#3b82f6',
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: entryTitle,
      });

      // Target Profit lines
      if (tradeSetup.tp1 > 0) {
        candlestickSeries.createPriceLine({
          price: tradeSetup.tp1,
          color: '#10b981',
          lineWidth: 1.5,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: tp1Title,
        });
      }

      if (tradeSetup.tp2 > 0) {
        candlestickSeries.createPriceLine({
          price: tradeSetup.tp2,
          color: '#059669',
          lineWidth: 1.5,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: tp2Title,
        });
      }

      if (tradeSetup.tp3 && tradeSetup.tp3 > 0) {
        candlestickSeries.createPriceLine({
          price: tradeSetup.tp3,
          color: '#06b6d4',
          lineWidth: 1.5,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: isLong ? 'TP3_long (Runner)' : 'TP3_short (Runner)',
        });
      }

      // Automated Fibonacci Extension Scale-Out Price Lines (Active Position)
      if (activePosition?.fibScalingEnabled && Array.isArray(activePosition.fibScaleTiers)) {
        activePosition.fibScaleTiers
          .filter(tier => tier.enabled && tier.targetPrice > 0)
          .forEach((tier) => {
            candlestickSeries.createPriceLine({
              price: tier.targetPrice,
              color: tier.hit ? '#64748b' : '#f59e0b',
              lineWidth: tier.hit ? 1 : 1.5,
              lineStyle: tier.hit ? LineStyle.Dotted : LineStyle.LargeDashed,
              axisLabelVisible: true,
              title: `${tier.hit ? '✓ ' : ''}Fib ${tier.ratio} (-${tier.closePct}%)`,
            });
          });
      }

      // Stop Loss
      if (tradeSetup.sl > 0) {
        candlestickSeries.createPriceLine({
          price: tradeSetup.sl,
          color: '#ef4444',
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: slTitle,
        });
      }

      if (typeof tradeSetup.trailingStop === 'number' && !isNaN(tradeSetup.trailingStop)) {
        candlestickSeries.createPriceLine({
          price: tradeSetup.trailingStop,
          color: '#f59e0b',
          lineWidth: 1.5,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: 'Trailing Stop',
        });
      }

      // Trend Pullback Two-Level Structural Separation Lines
      const trigger = activePosition?.triggerLevel || (coin as any).trendPullbackSignal?.triggerLevel;
      const invalidation = activePosition?.invalidationLevel || (coin as any).trendPullbackSignal?.invalidationLevel;

      if (trigger && trigger > 0 && Math.abs(trigger - tradeSetup.entry) > 0.0001) {
        candlestickSeries.createPriceLine({
          price: trigger,
          color: '#06b6d4',
          lineWidth: 1.5,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'Trigger Level (Breakout / Reclaim)',
        });
      }

      if (invalidation && invalidation > 0 && Math.abs(invalidation - tradeSetup.sl) > 0.0001) {
        candlestickSeries.createPriceLine({
          price: invalidation,
          color: '#e11d48',
          lineWidth: 1.5,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: 'Structural Invalidation (Swing Extreme)',
        });
      }
    }

    // 7b. Order Block Strategy Overlay (OB High, 50% Midpoint, OB Low, BOS Break Level, Liquidity Sweep)
    if (indicatorToggle.orderBlock && coin.orderBlockSignal && coin.orderBlockSignal.obHigh > 0) {
      const ob = coin.orderBlockSignal;
      const isBull = ob.obType === 'BULLISH';
      const obColor = isBull ? '#a855f7' : '#ec4899';

      candlestickSeries.createPriceLine({
        price: ob.obHigh,
        color: obColor,
        lineWidth: 1.5,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: `${ob.obType} OB High`,
      });

      candlestickSeries.createPriceLine({
        price: ob.obMidpoint,
        color: '#c084fc',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: 'OB 50% Equilibrium',
      });

      candlestickSeries.createPriceLine({
        price: ob.obLow,
        color: obColor,
        lineWidth: 1.5,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: `${ob.obType} OB Low`,
      });

      if (ob.structureBreakLevel && ob.structureBreakLevel > 0) {
        candlestickSeries.createPriceLine({
          price: ob.structureBreakLevel,
          color: '#6366f1',
          lineWidth: 1.5,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'BOS (Structure Break)',
        });
      }

      if (ob.liquidityLevelPrice && ob.liquidityLevelPrice > 0) {
        candlestickSeries.createPriceLine({
          price: ob.liquidityLevelPrice,
          color: '#06b6d4',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: '💧 Swept Liquidity',
        });
      }
    }

    // 8. RSI Sub-chart initialization
    let rsiChart: any = null;
    let rsiSeries: any = null;
    if (rsiContainerRef.current) {
      rsiChart = createChart(rsiContainerRef.current, {
        layout: {
          background: { type: ColorType.Solid, color: '#090d16' },
          textColor: '#9ca3af',
        },
        grid: {
          vertLines: { color: 'rgba(31, 41, 55, 0.2)' },
          horzLines: { color: 'rgba(31, 41, 55, 0.2)' },
        },
        width: rsiContainerRef.current.clientWidth,
        height: 100,
        timeScale: { visible: false },
      }) as any;

      rsiSeries = rsiChart.addSeries(LineSeries, { color: '#f59e0b', width: 1.5, title: 'RSI' });
      // Calculate manual RSI line to render
      // Pre-run calculation helper for rendering line
      for (let i = 15; i < closes.length; i++) {
        // Simple manual populate for sub chart to fit time alignment
      }
      const rsiArr = formattedCandles.map((c, i) => {
        let rVal = 50;
        // simplistic match to align indexing coordinates
        if (i < 14) rVal = 50;
        else {
          // get rsi from indicators
          rVal = coin.indicators.rsi;
        }
        return { time: c.time, value: rVal };
      });
      rsiSeries.setData(rsiArr);

      // Support levels lines on sub RSI
      rsiSeries.createPriceLine({ price: 70, color: 'rgba(239,68,68,0.4)', lineWidth: 1, lineStyle: LineStyle.Dashed, title: 'OB 70' });
      rsiSeries.createPriceLine({ price: 30, color: 'rgba(16,185,129,0.4)', lineWidth: 1, lineStyle: LineStyle.Dashed, title: 'OS 30' });
    }

    // 9. MACD Sub-chart initialization
    let macdChart: any = null;
    let macdSeries: any = null;
    let signalSeries: any = null;
    let histSeries: any = null;
    if (macdContainerRef.current) {
      macdChart = createChart(macdContainerRef.current, {
        layout: {
          background: { type: ColorType.Solid, color: '#090d16' },
          textColor: '#9ca3af',
        },
        grid: {
          vertLines: { color: 'rgba(31, 41, 55, 0.2)' },
          horzLines: { color: 'rgba(31, 41, 55, 0.2)' },
        },
        width: macdContainerRef.current.clientWidth,
        height: 100,
        timeScale: { visible: true },
      }) as any;

      macdSeries = macdChart.addSeries(LineSeries, { color: '#3b82f6', width: 1.2, title: 'MACD' });
      signalSeries = macdChart.addSeries(LineSeries, { color: '#f97316', width: 1.2, title: 'Signal' });
      histSeries = macdChart.addSeries(HistogramSeries, {
        upColor: 'rgba(16, 185, 129, 0.65)',
        downColor: 'rgba(239, 68, 68, 0.65)',
        title: 'Hist',
      });

      const macdSub = formattedCandles.map((c, i) => ({
        time: c.time,
        value: coin.indicators.macd.macd,
      }));
      const sigSub = formattedCandles.map((c, i) => ({
        time: c.time,
        value: coin.indicators.macd.signal,
      }));
      const histSub = formattedCandles.map((c, i) => ({
        time: c.time,
        value: coin.indicators.macd.histogram,
      }));

      macdSeries.setData(macdSub);
      signalSeries.setData(sigSub);
      histSeries.setData(histSub);
    }

    // Horizontal synchronized zoom alignment
    mainChart.timeScale().subscribeVisibleTimeRangeChange((range) => {
      if (range) {
        if (rsiChart) rsiChart.timeScale().setVisibleRange(range);
        if (macdChart) macdChart.timeScale().setVisibleRange(range);
      }
    });

    // Robust ResizeObserver for container resizing (such as mobile orientation changes and sidebar toggles)
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width;
        if (width > 0) {
          if (mainChart) mainChart.resize(width, 340);
          if (rsiChart && rsiContainerRef.current) rsiChart.resize(width, 100);
          if (macdChart && macdContainerRef.current) macdChart.resize(width, 100);
        }
      }
    });

    resizeObserver.observe(chartContainer);

    const handleResize = () => {
      const width = chartContainer.clientWidth;
      if (width > 0) {
        if (mainChart) mainChart.resize(width, 340);
        if (rsiChart && rsiContainerRef.current) rsiChart.resize(width, 100);
        if (macdChart && macdContainerRef.current) macdChart.resize(width, 100);
      }
    };

    window.addEventListener('resize', handleResize);

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', handleResize);
      mainChart.remove();
      if (rsiChart) rsiChart.remove();
      if (macdChart) macdChart.remove();
    };
  }, [coin, activePosition, indicatorToggle]);

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden p-3 sm:p-5 shadow-lg flex flex-col space-y-4">
      {/* Chart controls toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-gray-950/40 p-3 rounded-lg border border-gray-800/60">
        <div className="flex items-center space-x-2">
          <Activity className="w-4 h-4 text-indigo-400" />
          <h3 className="text-sm font-bold text-gray-200 uppercase tracking-wider">
            {coin.symbol} Trading Workspace
          </h3>
          <span className="text-[10px] font-mono bg-gray-800 text-gray-400 px-2.5 py-0.5 rounded-full font-bold uppercase tracking-wider select-none">
            {coin.status}
          </span>
        </div>

        {/* Toggles */}
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono leading-none">
          <button
            onClick={() => setIndicatorToggle({ ...indicatorToggle, emas: !indicatorToggle.emas })}
            className={`px-2 py-1 border rounded transition-all cursor-pointer font-semibold ${
              indicatorToggle.emas ? 'bg-indigo-650/10 border-indigo-500 text-indigo-400' : 'bg-gray-900 border-gray-800 text-gray-500'
            }`}
          >
            EMAs (9/55/200)
          </button>

          <button
            onClick={() => setIndicatorToggle({ ...indicatorToggle, vwap: !indicatorToggle.vwap })}
            className={`px-2 py-1 border rounded transition-all cursor-pointer font-semibold ${
              indicatorToggle.vwap ? 'bg-indigo-650/10 border-indigo-500 text-indigo-400' : 'bg-gray-900 border-gray-800 text-gray-500'
            }`}
          >
            VWAP
          </button>

          <button
            onClick={() => setIndicatorToggle({ ...indicatorToggle, superTrend: !indicatorToggle.superTrend })}
            className={`px-2 py-1 border rounded transition-all cursor-pointer font-semibold ${
              indicatorToggle.superTrend ? 'bg-indigo-650/10 border-indigo-500 text-indigo-400' : 'bg-gray-900 border-gray-800 text-gray-500'
            }`}
          >
            SUPERTREND
          </button>

          <button
            onClick={() => setIndicatorToggle({ ...indicatorToggle, fibonacci: !indicatorToggle.fibonacci })}
            className={`px-2 py-1 border rounded transition-all cursor-pointer font-semibold ${
              indicatorToggle.fibonacci ? 'bg-indigo-650/10 border-indigo-500 text-indigo-400' : 'bg-gray-900 border-gray-800 text-gray-500'
            }`}
          >
            FIBONACCI
          </button>

          <button
            onClick={() => setIndicatorToggle({ ...indicatorToggle, sr: !indicatorToggle.sr })}
            className={`px-2 py-1 border rounded transition-all cursor-pointer font-semibold ${
              indicatorToggle.sr ? 'bg-indigo-650/10 border-indigo-500 text-indigo-400' : 'bg-gray-900 border-gray-800 text-gray-500'
            }`}
          >
            S/R ZONES
          </button>

          <button
            onClick={() => setIndicatorToggle({ ...indicatorToggle, vcb: !indicatorToggle.vcb })}
            className={`px-2 py-1 border rounded transition-all cursor-pointer font-semibold ${
              indicatorToggle.vcb ? 'bg-amber-500/20 border-amber-500 text-amber-300' : 'bg-gray-900 border-gray-800 text-gray-500'
            }`}
          >
            VCB BOX (H/L)
          </button>

          <button
            onClick={() => setIndicatorToggle({ ...indicatorToggle, orderBlock: !indicatorToggle.orderBlock })}
            className={`px-2 py-1 border rounded transition-all cursor-pointer font-semibold ${
              indicatorToggle.orderBlock ? 'bg-purple-600/20 border-purple-500 text-purple-300' : 'bg-gray-900 border-gray-800 text-gray-500'
            }`}
          >
            ORDER BLOCK
          </button>
        </div>
      </div>

      {/* Main Candlestick Chart */}
      <div className="relative border border-gray-800 rounded-lg overflow-hidden flex flex-col bg-gray-950">
        {/* Floating Order Block Strategy Zone Banner */}
        {indicatorToggle.orderBlock && coin.orderBlockSignal && coin.orderBlockSignal.obHigh > 0 && (
          <div className="absolute top-2.5 right-3 z-10 pointer-events-none flex flex-wrap items-center gap-2 text-[10px] font-mono bg-purple-950/90 backdrop-blur-md border border-purple-500/40 px-3 py-1.5 rounded-md shadow-lg text-gray-300">
            <span className="flex items-center gap-1 font-bold text-purple-300">
              <Box className="w-3.5 h-3.5" /> Order Block ({coin.orderBlockSignal.obType})
            </span>
            <span className="text-gray-600">|</span>
            <span>Zone: [${formatPrice(coin.orderBlockSignal.obLow)} - ${formatPrice(coin.orderBlockSignal.obHigh)}]</span>
            <span className="text-gray-600">|</span>
            <span>RR: <strong className="text-emerald-400">1:{coin.orderBlockSignal.riskRewardRatio.toFixed(1)}</strong></span>
            <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
              coin.orderBlockSignal.setupStatus === 'VALID' ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/50 animate-pulse' :
              coin.orderBlockSignal.setupStatus === 'WAITING' ? 'bg-amber-500/20 text-amber-300 border border-amber-500/50' :
              'bg-rose-500/20 text-rose-300 border border-rose-500/50'
            }`}>
              {coin.orderBlockSignal.setupStatus}
            </span>
          </div>
        )}
        {/* Floating VCB Compression Zone Banner */}
        {indicatorToggle.vcb && coin.vcb && coin.vcb.windowHigh > 0 && (
          <div className="absolute top-2.5 left-3 z-10 pointer-events-none flex flex-wrap items-center gap-2 text-[10px] font-mono bg-gray-950/85 backdrop-blur-md border border-amber-500/40 px-3 py-1.5 rounded-md shadow-lg text-gray-300">
            <span className="flex items-center gap-1 font-bold text-amber-400">
              <Target className="w-3.5 h-3.5" /> VCB Box
            </span>
            <span className="text-gray-600">|</span>
            <span>H_comp: <strong className="text-amber-300">${formatPrice(coin.vcb.windowHigh)}</strong></span>
            <span>L_comp: <strong className="text-amber-300">${formatPrice(coin.vcb.windowLow)}</strong></span>
            <span className="text-gray-600">|</span>
            <span className={coin.vcb.priorTrend === 'UPTREND' ? 'text-emerald-400 font-semibold' : coin.vcb.priorTrend === 'DOWNTREND' ? 'text-rose-400 font-semibold' : 'text-gray-400 font-semibold'}>
              Prior: {coin.vcb.priorTrend || 'NEUTRAL'}
            </span>
            {coin.vcb.isCompressed && (
              <span className="bg-amber-500/20 text-amber-300 border border-amber-500/50 px-1.5 py-0.5 rounded text-[9px] font-bold">
                COMPRESSION ZONE
              </span>
            )}
            {coin.vcb.breakout && (
              <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${coin.vcb.breakout.direction === 'LONG' ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/50' : 'bg-rose-500/20 text-rose-300 border border-rose-500/50'}`}>
                {coin.vcb.breakout.direction} BREAKOUT
              </span>
            )}
          </div>
        )}

        {/* Main Candle chart */}
        <div ref={chartContainerRef} className="w-full h-[340px]" />

        {/* RSI panel */}
        <div className="border-t border-gray-800 p-1 flex flex-col bg-[#090d16]">
          <span className="text-[9px] font-bold font-sans text-gray-400 pl-4 uppercase tracking-widest block py-0.5 border-b border-gray-900">
            Relative Strength Index
          </span>
          <div ref={rsiContainerRef} className="w-full h-[100px]" />
        </div>

        {/* MACD panel */}
        <div className="border-t border-gray-800 p-1 flex flex-col bg-[#090d16]">
          <span className="text-[9px] font-bold font-sans text-gray-400 pl-4 uppercase tracking-widest block py-0.5 border-b border-gray-900">
            MACD (Moving Average Convergence Divergence)
          </span>
          <div ref={macdContainerRef} className="w-full h-[100px]" />
        </div>
      </div>

      {/* Metric strip below */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 bg-gray-950/45 p-3 rounded-lg border border-gray-800/40 text-[11px] font-mono text-gray-400 leading-relaxed">
        <div className="flex flex-col justify-between p-1">
          <span className="text-gray-500 uppercase font-bold text-[9px] tracking-wider mb-1">RSI (14) Status</span>
          <span className="text-gray-200">
            Value:{' '}
            <span className="font-bold text-indigo-400">{coin.indicators.rsi.toFixed(2)}</span>
          </span>
          <span className="text-[10px] text-gray-500">
            {coin.indicators.rsiDivergence
              ? `Divergence: ${coin.indicators.rsiDivergence.toUpperCase()}`
              : 'Consistent momentum'}
          </span>
        </div>

        <div className="flex flex-col justify-between p-1">
          <span className="text-gray-500 uppercase font-bold text-[9px] tracking-wider mb-1">MACD Status</span>
          <span className="text-gray-200">
            Hist:{' '}
            <span
              className={`font-bold ${coin.indicators.macd.histogram >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}
            >
              {coin.indicators.macd.histogram.toFixed(4)}
            </span>
          </span>
          <span className="text-[10px] text-gray-500">
            {coin.indicators.macd.macd > coin.indicators.macd.signal ? 'Bullish Cross' : 'Bearish Cross'}
          </span>
        </div>

        <div className="flex flex-col justify-between p-1">
          <span className="text-gray-500 uppercase font-bold text-[9px] tracking-wider mb-1">trend strength (ADX)</span>
          <span className="text-gray-200">
            ADX:{' '}
            <span className="font-bold text-amber-400">{coin.indicators.adx.adx.toFixed(1)}</span>
          </span>
          <span className="text-[10px] text-gray-500">
            DI+ ({coin.indicators.adx.plusDI.toFixed(0)}) vs DI- ({coin.indicators.adx.minusDI.toFixed(0)})
          </span>
        </div>

        <div className="flex flex-col justify-between p-1">
          <span className="text-gray-500 uppercase font-bold text-[9px] tracking-wider mb-1 font-sans">Active Target Levels</span>
          <span className="text-gray-200">
            Fib 61.8%:{' '}
            <span className="font-bold text-teal-400">
              ${formatPrice(coin.indicators.fib.levels['0.618'] || 0)}
            </span>
          </span>
          <span className="text-[10px] text-gray-500">
            S/R:{' '}
            <span className="text-emerald-400 font-bold">{coin.indicators.supportResistance.supports.length}</span> S,{' '}
            <span className="text-rose-400 font-bold">{coin.indicators.supportResistance.resistances.length}</span> R
          </span>
        </div>
      </div>
    </div>
  );
}
