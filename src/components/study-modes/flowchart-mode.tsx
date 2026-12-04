'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import {
  ZoomIn,
  ZoomOut,
  Maximize2,
  Download,
  Copy,
  Check,
  Map,
  AlertTriangle,
  Edit3,
  Save,
  X,
  Lock,
  Sparkles,
} from 'lucide-react';
import {
  sanitizeMermaid,
  repairMermaidForRetry,
  extractSubgraphBlocks,
  countMermaidNodes,
  createFallbackMermaid,
} from '@/lib/mermaid-utils';

interface FlowchartModeProps {
  code: string;
  onSelectReference?: (text: string) => void;
  isPro?: boolean;
  onRequirePro?: () => void;
  onUpdateCode?: (newCode: string) => void;
}

export function FlowchartMode({
  code,
  onSelectReference,
  isPro = false,
  onRequirePro,
  onUpdateCode,
}: FlowchartModeProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [usedFallback, setUsedFallback] = useState(false);
  const [scale, setScale] = useState(1);
  const scaleRef = useRef(1);
  useEffect(() => {
    scaleRef.current = scale;
  }, [scale]);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [showMiniMap, setShowMiniMap] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [nodeCount, setNodeCount] = useState(0);

  // Human-in-the-loop Mermaid inline editor state
  const [isEditing, setIsEditing] = useState(false);
  const [draftCode, setDraftCode] = useState(code);
  const [editorError, setEditorError] = useState<string | null>(null);

  const computeAndApplyFitScale = useCallback(() => {
    const svgEl = containerRef.current?.querySelector('svg');
    const viewportEl = viewportRef.current;
    if (!svgEl || !viewportEl) {
      setScale(1);
      setPosition({ x: 0, y: 0 });
      return;
    }

    const vpRect = viewportEl.getBoundingClientRect();
    let svgW = 0;
    let svgH = 0;
    const vb = svgEl.getAttribute('viewBox');
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/);
      if (parts.length === 4) {
        svgW = parseFloat(parts[2]) || 0;
        svgH = parseFloat(parts[3]) || 0;
      }
    }
    if (!svgW || !svgH) {
      const box = svgEl.getBoundingClientRect();
      svgW = box.width / Math.max(0.1, scaleRef.current);
      svgH = box.height / Math.max(0.1, scaleRef.current);
    }

    if (vpRect.width > 80 && vpRect.height > 80 && svgW > 40 && svgH > 40) {
      const fit = Math.min((vpRect.width - 48) / svgW, (vpRect.height - 48) / svgH);
      const clampedFit = Math.max(0.08, Math.min(1.15, Number(fit.toFixed(3))));
      setScale(clampedFit);
      setPosition({ x: 0, y: 0 });
    } else {
      setScale(1);
      setPosition({ x: 0, y: 0 });
    }
  }, []);

  const cleanupMermaidErrorDOM = () => {
    if (typeof document !== 'undefined') {
      document.querySelectorAll('[id^="dmermaid"], [id^="mermaid-"]').forEach((el) => {
        if (el.parentNode === document.body) {
          el.remove();
        }
      });
    }
  };

  useEffect(() => {
    let cancelled = false;

    async function renderDiagram() {
      if (!containerRef.current || !code) return;

      try {
        setError(null);
        setUsedFallback(false);
        const mermaid = (await import('mermaid')).default;
        if (cancelled) return;

        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'loose',
          suppressErrorRendering: true,
          theme: 'neutral',
          themeVariables: {
            primaryColor: '#e0e7ff',
            primaryTextColor: '#0f172a',
            primaryBorderColor: '#6366f1',
            lineColor: '#64748b',
            secondaryColor: '#f8fafc',
            tertiaryColor: '#ffffff',
            background: '#ffffff',
            mainBkg: '#ffffff',
            nodeBorder: '#cbd5e1',
            clusterBkg: '#f8fafc',
            titleColor: '#0f172a',
            edgeLabelBackground: '#ffffff',
            fontFamily: 'Inter, system-ui, sans-serif',
            fontSize: '13px',
          },
          flowchart: {
            htmlLabels: true,
            curve: 'basis',
            useMaxWidth: false,
          },
        });

        const uniqueId = `mermaid-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
        const sanitized = sanitizeMermaid(code);

        const mountSvg = (renderedSvg: string, sourceCode: string) => {
          if (!containerRef.current) return;
          containerRef.current.innerHTML = renderedSvg;
          const svgEl = containerRef.current.querySelector('svg');
          if (svgEl) {
            const vb = svgEl.getAttribute('viewBox');
            if (vb) {
              const parts = vb.trim().split(/[\s,]+/);
              const vbW = parseFloat(parts[2] || '0');
              const vbH = parseFloat(parts[3] || '0');
              if (vbW > 0 && vbH > 0) {
                svgEl.style.width = `${vbW}px`;
                svgEl.style.height = `${vbH}px`;
                svgEl.style.maxWidth = 'none';
                svgEl.style.display = 'block';
              }
            }
          }
          setNodeCount(countMermaidNodes(sourceCode));
          cleanupMermaidErrorDOM();
          requestAnimationFrame(() => {
            if (!cancelled) computeAndApplyFitScale();
          });
        };

        try {
          const { svg } = await mermaid.render(uniqueId, sanitized);
          if (cancelled || !containerRef.current) return;
          mountSvg(svg, sanitized);
        } catch (initialErr) {
          if (cancelled || !containerRef.current) return;
          console.warn('Initial Mermaid render failed, attempting progressive repair:', initialErr);
          cleanupMermaidErrorDOM();

          const repairedCode = repairMermaidForRetry(sanitized);
          try {
            const repairId = `mermaid-rep-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
            const { svg } = await mermaid.render(repairId, repairedCode);
            if (cancelled || !containerRef.current) return;
            mountSvg(svg, repairedCode);
          } catch (repairErr) {
            if (cancelled || !containerRef.current) return;
            console.warn('Repaired Mermaid render failed, attempting subgraph isolation:', repairErr);
            cleanupMermaidErrorDOM();

            // Last-resort subgraph isolation using balanced line-by-line extractor
            const subgraphBlocks = extractSubgraphBlocks(repairedCode);
            const validBlocks: string[] = [];
            for (let idx = 0; idx < subgraphBlocks.length; idx++) {
              const block = subgraphBlocks[idx];
              const testChart = `graph TD\n${block}`;
              try {
                await mermaid.parse(testChart);
                validBlocks.push(block);
              } catch {
                // Skip only the corrupted subgraph
              }
            }

            if (validBlocks.length > 0) {
              const firstNodes = validBlocks.map((blk) => {
                const bodyLines = blk.split('\n').slice(1, -1);
                for (const bl of bodyLines) {
                  const m = bl.trim().match(/^([a-zA-Z0-9_]+)/);
                  if (m) return m[1];
                }
                return '';
              });

              const edges = firstNodes
                .map((fn, idx) => {
                  if (!fn) return '';
                  if (idx < 2) return `    Root --> ${fn}`;
                  const parent = firstNodes[idx - 2];
                  return parent ? `    ${parent} -.-> ${fn}` : `    Root --> ${fn}`;
                })
                .filter(Boolean)
                .join('\n');

              const partialChart = `graph TD\n    Root(["🎯 Document Concept Map"])\n${edges}\n${validBlocks.join('\n')}`;
              const partialId = `mermaid-part-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
              const { svg } = await mermaid.render(partialId, partialChart);
              if (cancelled || !containerRef.current) return;
              mountSvg(svg, partialChart);
            } else {
              setUsedFallback(true);
              const fallbackCode = createFallbackMermaid('Document Concept Overview');
              const fallbackId = `mermaid-fb-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
              const { svg } = await mermaid.render(fallbackId, fallbackCode);
              if (cancelled || !containerRef.current) return;
              mountSvg(svg, fallbackCode);
            }
          }
        }

        // Attach click listeners to diagram node elements for bidirectional source highlighting
        if (!cancelled && containerRef.current && onSelectReference) {
          const nodes = containerRef.current.querySelectorAll('.node, .cluster');
          nodes.forEach((node) => {
            (node as HTMLElement).style.cursor = 'pointer';
            (node as HTMLElement).title = 'Click to find in source text';
            node.addEventListener('click', (e) => {
              e.stopPropagation();
              const rawText = node.textContent?.trim() || '';
              // Strip leading emojis/symbols for cleaner source lookup
              const cleaned = rawText.replace(/^[\p{Emoji}\p{Symbol}\s]+/gu, '').trim();
              if (cleaned) {
                onSelectReference(cleaned);
              }
            });
          });
        }
      } catch (err) {
        if (cancelled) return;
        console.error('Mermaid render final error:', err);
        cleanupMermaidErrorDOM();
        setError('Could not render the flowchart automatically. You can inspect or edit the Mermaid code below.');
      }
    }

    renderDiagram();

    return () => {
      cancelled = true;
    };
  }, [code, onSelectReference, computeAndApplyFitScale]);

  const handleApplyEdit = async () => {
    setEditorError(null);
    const cleaned = sanitizeMermaid(draftCode);
    if (!cleaned.trim()) {
      setEditorError('Mermaid code cannot be empty.');
      return;
    }

    try {
      const mermaid = (await import('mermaid')).default;
      const testId = `mermaid-validate-${Date.now()}`;
      await mermaid.render(testId, cleaned);
      cleanupMermaidErrorDOM();
      onUpdateCode?.(cleaned);
      setIsEditing(false);
      setUsedFallback(false);
    } catch (err) {
      cleanupMermaidErrorDOM();
      const msg = err instanceof Error ? err.message : 'Invalid Mermaid syntax.';
      setEditorError(`Syntax check failed: ${msg}`);
    }
  };

  const handleZoomIn = useCallback(() => {
    setScale((s) => Math.min(s + 0.25, 3));
  }, []);

  const handleZoomOut = useCallback(() => {
    setScale((s) => Math.max(s - 0.15, 0.08));
  }, []);

  const handleFitToScreen = useCallback(() => {
    computeAndApplyFitScale();
  }, [computeAndApplyFitScale]);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      setIsDragging(true);
      setDragStart({ x: e.clientX - position.x, y: e.clientY - position.y });
    },
    [position]
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isDragging) return;
      setPosition({
        x: e.clientX - dragStart.x,
        y: e.clientY - dragStart.y,
      });
    },
    [isDragging, dragStart]
  );

  const handleMouseUp = useCallback(() => {
    setIsDragging(false);
  }, []);

  const handleWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? -0.08 : 0.08;
    setScale((s) => Math.max(0.08, Math.min(3, Number((s + delta).toFixed(3)))));
  }, []);

  const getPreparedSVG = (addWatermark: boolean, stripForeignObject = false) => {
    const svgElement = containerRef.current?.querySelector('svg');
    if (!svgElement) return null;

    const svgClone = svgElement.cloneNode(true) as SVGElement;
    svgClone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

    if (stripForeignObject) {
      // Replace HTML foreignObject nodes with native SVG <text> so Canvas export never taints
      svgClone.querySelectorAll('foreignObject').forEach((fo) => {
        const label = fo.textContent?.replace(/\s+/g, ' ').trim() || '';
        const x = parseFloat(fo.getAttribute('x') || '0');
        const y = parseFloat(fo.getAttribute('y') || '0');
        const w = parseFloat(fo.getAttribute('width') || '120');
        const h = parseFloat(fo.getAttribute('height') || '24');
        if (label) {
          const txt = document.createElementNS('http://www.w3.org/2000/svg', 'text');
          txt.setAttribute('x', String(x + w / 2));
          txt.setAttribute('y', String(y + h / 2 + 4));
          txt.setAttribute('text-anchor', 'middle');
          txt.setAttribute('fill', '#0f172a');
          txt.setAttribute('font-size', '12');
          txt.setAttribute('font-family', 'Inter, system-ui, sans-serif');
          txt.textContent = label;
          fo.parentNode?.replaceChild(txt, fo);
        } else {
          fo.remove();
        }
      });
    }

    const viewBox = svgClone.getAttribute('viewBox');
    let width = 900;
    let height = 650;

    if (viewBox) {
      const parts = viewBox.split(' ');
      if (parts.length === 4) {
        width = Math.max(200, parseFloat(parts[2]) || 900);
        height = Math.max(200, parseFloat(parts[3]) || 650);
      }
    }

    if (addWatermark) {
      const textNode = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      textNode.setAttribute('x', String(Math.max(20, width - 130)));
      textNode.setAttribute('y', String(Math.max(30, height - 20)));
      textNode.setAttribute('fill', '#94a3b8');
      textNode.setAttribute('font-size', '14');
      textNode.setAttribute('font-family', 'sans-serif');
      textNode.setAttribute('font-weight', '600');
      textNode.setAttribute('opacity', '0.65');
      textNode.textContent = 'LearnSpine';
      svgClone.appendChild(textNode);
    }

    return {
      svgString: new XMLSerializer().serializeToString(svgClone),
      width,
      height,
    };
  };

  const handleDownloadSVG = () => {
    if (!isPro && onRequirePro) {
      setShowExportMenu(false);
      onRequirePro();
      return;
    }
    const data = getPreparedSVG(false);
    if (!data) return;

    const svgBlob = new Blob([data.svgString], { type: 'image/svg+xml;charset=utf-8' });
    const svgUrl = URL.createObjectURL(svgBlob);
    const link = document.createElement('a');
    link.href = svgUrl;
    link.download = 'learnspine-flowchart.svg';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(svgUrl);
    setShowExportMenu(false);
  };

  const renderSvgToPngDataUrl = (addWatermark: boolean, scaleFactor: number) =>
    new Promise<{ pngUrl: string; width: number; height: number } | null>((resolve) => {
      const data = getPreparedSVG(addWatermark, true);
      if (!data) {
        resolve(null);
        return;
      }

      const svgBlob = new Blob([data.svgString], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(svgBlob);
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(data.width * scaleFactor);
        canvas.height = Math.round(data.height * scaleFactor);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          try {
            const pngUrl = canvas.toDataURL('image/png');
            URL.revokeObjectURL(url);
            resolve({ pngUrl, width: data.width, height: data.height });
          } catch {
            URL.revokeObjectURL(url);
            resolve(null);
          }
        } else {
          URL.revokeObjectURL(url);
          resolve(null);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });

  const handleDownloadPNG = async () => {
    const rendered = await renderSvgToPngDataUrl(!isPro, isPro ? 3 : 1.5);
    if (!rendered) return;
    const link = document.createElement('a');
    link.href = rendered.pngUrl;
    link.download = 'learnspine-flowchart.png';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setShowExportMenu(false);
  };

  const handleDownloadPDF = async () => {
    if (!isPro && onRequirePro) {
      setShowExportMenu(false);
      onRequirePro();
      return;
    }
    const rendered = await renderSvgToPngDataUrl(false, 2.5);
    if (!rendered) return;

    const { jsPDF } = await import('jspdf');
    const orientation = rendered.width >= rendered.height ? 'landscape' : 'portrait';
    const pdf = new jsPDF({
      orientation,
      unit: 'px',
      format: [rendered.width + 48, rendered.height + 64],
    });
    pdf.setFontSize(12);
    pdf.setTextColor('#475569');
    pdf.text('LearnSpine Pro Study Flowchart', 24, 24);
    pdf.addImage(rendered.pngUrl, 'PNG', 24, 36, rendered.width, rendered.height);
    pdf.save('learnspine-flowchart.pdf');
    setShowExportMenu(false);
  };

  const handleCopyMarkdown = () => {
    const mdBlock = '```mermaid\n' + code + '\n```';
    navigator.clipboard.writeText(mdBlock);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
    setShowExportMenu(false);
  };

  if (error) {
    return (
      <div className="card" style={{ padding: '2.5rem', textAlign: 'center', backgroundColor: '#ffffff' }}>
        <AlertTriangle
          className="w-10 h-10 mx-auto mb-3"
          style={{ color: 'var(--color-accent-red)', display: 'block', margin: '0 auto 1rem' }}
        />
        <h3 style={{ fontSize: '1.125rem', fontWeight: 600, color: 'var(--color-text-primary)', marginBottom: '0.5rem' }}>
          Flowchart Display Notice
        </h3>
        <p style={{ fontSize: '0.875rem', color: 'var(--color-text-secondary)', marginBottom: '1.25rem' }}>{error}</p>
        <div style={{ textAlign: 'left', maxWidth: '600px', margin: '0 auto' }}>
          <pre
            style={{
              padding: '1rem',
              borderRadius: '8px',
              backgroundColor: '#f8fafc',
              border: '1px solid #e2e8f0',
              fontSize: '0.75rem',
              color: '#334155',
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
            }}
          >
            {code}
          </pre>
        </div>
      </div>
    );
  }

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', minHeight: '520px', display: 'flex', flexDirection: 'column' }}>
      {/* Top action / controls bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0.75rem 1rem',
          backgroundColor: '#ffffff',
          border: '1px solid #e2e8f0',
          borderBottom: 'none',
          borderTopLeftRadius: '12px',
          borderTopRightRadius: '12px',
          fontSize: '0.8125rem',
          color: '#475569',
          gap: '0.5rem',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <span style={{ fontWeight: 600, color: '#0f172a' }}>Flowchart Canvas</span>
          {nodeCount > 0 && (
            <span
              style={{
                fontSize: '0.7rem',
                fontWeight: 700,
                padding: '1px 7px',
                borderRadius: '999px',
                backgroundColor: '#eef2ff',
                color: '#4338ca',
              }}
            >
              {nodeCount} nodes
            </span>
          )}
          <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>•</span>
          <span style={{ fontSize: '0.75rem', color: '#64748b' }}>Click any node to locate source reference</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          {onUpdateCode && (
            <button
              type="button"
              onClick={() => {
                setEditorError(null);
                setDraftCode(code);
                setIsEditing(!isEditing);
              }}
              className="btn-ghost"
              style={{
                padding: '0.4rem 0.75rem',
                fontSize: '0.8rem',
                border: '1px solid #e2e8f0',
                backgroundColor: isEditing ? '#eef2ff' : '#ffffff',
                color: isEditing ? '#4f46e5' : '#475569',
              }}
            >
              <Edit3 className="w-3.5 h-3.5" />
              <span>{isEditing ? 'Close Editor' : 'Edit Mermaid'}</span>
            </button>
          )}

          {/* Export & Lecture Slide Menu */}
          <div style={{ position: 'relative' }}>
            <button
              onClick={() => setShowExportMenu(!showExportMenu)}
              className="btn-secondary"
              style={{
                padding: '0.4rem 0.85rem',
                fontSize: '0.8rem',
                display: 'flex',
                alignItems: 'center',
                gap: '0.4rem',
              }}
            >
              <Download className="w-3.5 h-3.5 text-indigo-600" />
              <span>Export Diagram</span>
            </button>

            {showExportMenu && (
              <div
                className="animate-slide-down card"
                style={{
                  position: 'absolute',
                  top: '100%',
                  right: 0,
                  marginTop: '0.4rem',
                  zIndex: 60,
                  width: '235px',
                  padding: '0.35rem',
                  backgroundColor: '#ffffff',
                  boxShadow: 'var(--shadow-lg)',
                }}
              >
                <button
                  onClick={handleDownloadPNG}
                  className="btn-ghost"
                  style={{ width: '100%', justifyContent: 'space-between', padding: '0.45rem 0.75rem', fontSize: '0.8rem' }}
                >
                  <span>PNG Image {isPro ? '(High Res)' : '(Standard)'}</span>
                </button>
                <button
                  onClick={handleDownloadSVG}
                  className="btn-ghost"
                  style={{ width: '100%', justifyContent: 'space-between', padding: '0.45rem 0.75rem', fontSize: '0.8rem' }}
                >
                  <span>SVG Vector</span>
                  {!isPro && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', fontSize: '0.68rem', fontWeight: 700, color: '#b45309', backgroundColor: '#fef3c7', padding: '1px 6px', borderRadius: '999px' }}>
                      <Lock className="w-2.5 h-2.5" /> Pro
                    </span>
                  )}
                </button>
                <button
                  onClick={handleDownloadPDF}
                  className="btn-ghost"
                  style={{ width: '100%', justifyContent: 'space-between', padding: '0.45rem 0.75rem', fontSize: '0.8rem' }}
                >
                  <span>PDF Slide Export</span>
                  {!isPro && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', fontSize: '0.68rem', fontWeight: 700, color: '#b45309', backgroundColor: '#fef3c7', padding: '1px 6px', borderRadius: '999px' }}>
                      <Lock className="w-2.5 h-2.5" /> Pro
                    </span>
                  )}
                </button>
                <button
                  onClick={handleCopyMarkdown}
                  className="btn-ghost"
                  style={{ width: '100%', justifyContent: 'flex-start', padding: '0.45rem 0.75rem', fontSize: '0.8rem' }}
                >
                  {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-500" />}
                  Copy Mermaid / Slides
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Poka-Yoke Fallback Banner (Never silently show dummy diagram) */}
      {usedFallback && (
        <div
          style={{
            padding: '0.55rem 1rem',
            backgroundColor: '#fffbeb',
            borderLeft: '1px solid #e2e8f0',
            borderRight: '1px solid #e2e8f0',
            borderBottom: '1px solid #fde68a',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            fontSize: '0.78rem',
            color: '#92400e',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600" />
            <span>
              <strong>Simplified fallback shown:</strong> The AI flowchart syntax could not be rendered automatically.
            </span>
          </div>
          {onUpdateCode && (
            <button
              type="button"
              onClick={() => setIsEditing(true)}
              style={{
                border: '1px solid #f59e0b',
                backgroundColor: '#ffffff',
                color: '#b45309',
                borderRadius: '6px',
                padding: '0.2rem 0.6rem',
                fontSize: '0.72rem',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Inspect / Fix Mermaid
            </button>
          )}
        </div>
      )}

      {/* Inline Mermaid Editor Drawer */}
      {isEditing && onUpdateCode && (
        <div
          style={{
            padding: '0.875rem 1rem',
            backgroundColor: '#f8fafc',
            border: '1px solid #e2e8f0',
            borderBottom: 'none',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
              <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
              Edit Mermaid Flowchart Syntax
            </span>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <button
                type="button"
                onClick={() => setIsEditing(false)}
                className="btn-ghost"
                style={{ padding: '0.25rem 0.6rem', fontSize: '0.75rem' }}
              >
                <X className="w-3.5 h-3.5" />
                Cancel
              </button>
              <button
                type="button"
                onClick={handleApplyEdit}
                className="btn-primary"
                style={{ padding: '0.25rem 0.75rem', fontSize: '0.75rem' }}
              >
                <Save className="w-3.5 h-3.5" />
                Apply & Render
              </button>
            </div>
          </div>

          <textarea
            value={draftCode}
            onChange={(e) => setDraftCode(e.target.value)}
            rows={7}
            style={{
              width: '100%',
              padding: '0.65rem',
              fontSize: '0.78rem',
              fontFamily: 'monospace',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              backgroundColor: '#ffffff',
              color: '#0f172a',
              resize: 'vertical',
            }}
          />

          {editorError && (
            <div style={{ fontSize: '0.75rem', color: '#dc2626', fontWeight: 500 }}>
              {editorError}
            </div>
          )}
        </div>
      )}

      {/* Main Interactive Diagram Viewport */}
      <div
        ref={viewportRef}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onWheel={handleWheel}
        style={{
          flex: 1,
          minHeight: '560px',
          backgroundColor: '#f8fafc',
          border: '1px solid #e2e8f0',
          borderBottomLeftRadius: '12px',
          borderBottomRightRadius: '12px',
          position: 'relative',
          overflow: 'hidden',
          cursor: isDragging ? 'grabbing' : 'grab',
          userSelect: 'none',
        }}
      >
        <div
          style={{
            position: 'absolute',
            inset: 0,
            backgroundImage: 'radial-gradient(#cbd5e1 1px, transparent 1px)',
            backgroundSize: '24px 24px',
            opacity: 0.5,
            pointerEvents: 'none',
          }}
        />

        <div
          ref={containerRef}
          style={{
            position: 'absolute',
            top: '50%',
            left: '50%',
            width: 'max-content',
            height: 'max-content',
            transform: `translate(calc(-50% + ${position.x}px), calc(-50% + ${position.y}px)) scale(${scale})`,
            transformOrigin: 'center center',
            transition: isDragging ? 'none' : 'transform 0.15s ease-out',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '2rem',
          }}
        />

        {/* Floating Canvas Controls: Bottom Right */}
        <div
          style={{
            position: 'absolute',
            bottom: '16px',
            right: '16px',
            display: 'flex',
            alignItems: 'center',
            gap: '0.35rem',
            backgroundColor: '#ffffff',
            padding: '0.25rem',
            borderRadius: '8px',
            border: '1px solid #e2e8f0',
            boxShadow: 'var(--shadow-md)',
            zIndex: 30,
          }}
        >
          <button onClick={handleZoomIn} className="btn-ghost" style={{ width: '32px', height: '32px', padding: 0 }} title="Zoom In">
            <ZoomIn className="w-4 h-4 text-slate-700" />
          </button>
          <span style={{ fontSize: '0.75rem', fontWeight: 600, color: '#475569', minWidth: '40px', textAlign: 'center' }}>
            {Math.round(scale * 100)}%
          </span>
          <button onClick={handleZoomOut} className="btn-ghost" style={{ width: '32px', height: '32px', padding: 0 }} title="Zoom Out">
            <ZoomOut className="w-4 h-4 text-slate-700" />
          </button>
          <div style={{ width: '1px', height: '18px', backgroundColor: '#e2e8f0' }} />
          <button
            onClick={handleFitToScreen}
            className="btn-ghost"
            style={{ width: '32px', height: '32px', padding: 0 }}
            title="Fit to Screen (Reset View)"
          >
            <Maximize2 className="w-3.5 h-3.5 text-slate-700" />
          </button>
          <button
            onClick={() => setShowMiniMap(!showMiniMap)}
            className="btn-ghost"
            style={{
              width: '32px',
              height: '32px',
              padding: 0,
              backgroundColor: showMiniMap ? '#eef2ff' : 'transparent',
              color: showMiniMap ? '#4f46e5' : '#475569',
            }}
            title="Toggle Mini-map"
          >
            <Map className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Toggleable Mini-Map Overlay */}
        {showMiniMap && (
          <div
            className="card animate-scale-in"
            style={{
              position: 'absolute',
              bottom: '60px',
              right: '16px',
              width: '160px',
              height: '110px',
              backgroundColor: '#ffffff',
              border: '1px solid #cbd5e1',
              boxShadow: 'var(--shadow-md)',
              padding: '0.5rem',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              zIndex: 35,
            }}
          >
            <div style={{ fontSize: '0.65rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>
              Mini-Map
            </div>
            <div
              style={{
                flex: 1,
                border: '1px dashed #cbd5e1',
                borderRadius: '4px',
                backgroundColor: '#f8fafc',
                position: 'relative',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <div
                style={{
                  width: `${Math.max(16, Math.min(80, 50 / scale))}px`,
                  height: `${Math.max(12, Math.min(60, 36 / scale))}px`,
                  border: '1.5px solid #4f46e5',
                  backgroundColor: 'rgba(79, 70, 229, 0.1)',
                  borderRadius: '2px',
                  transform: `translate(${-position.x / 25}px, ${-position.y / 25}px)`,
                }}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
