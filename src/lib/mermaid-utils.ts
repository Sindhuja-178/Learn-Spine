/**
 * Utility functions for sanitizing, repairing, and safely merging Mermaid.js flowcharts.
 */

const RESERVED_NODE_IDS = new Set([
  'end',
  'subgraph',
  'graph',
  'flowchart',
  'class',
  'classdef',
  'style',
  'linkstyle',
  'click',
  'direction',
]);

function cleanLabel(label: string): string {
  let clean = label.trim().replace(/^["']+|["']+$/g, '').trim();

  // If unmatched trailing parentheses e.g. "Charging (LED indicators))" -> "Charging (LED indicators)"
  const openParen = (clean.match(/\(/g) || []).length;
  const closeParen = (clean.match(/\)/g) || []).length;
  if (closeParen > openParen) {
    clean = clean.replace(/\)+$/, (match) => match.slice(0, openParen - closeParen));
  }

  // Replace characters that frequently break Mermaid Jison parser inside labels
  clean = clean
    .replace(/"/g, "'")
    .replace(/[\[\]\{\};#<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return `"${clean || 'Concept'}"`;
}

function safeNodeId(id: string): string {
  return RESERVED_NODE_IDS.has(id.toLowerCase()) ? `n_${id}` : id;
}

export interface StructuredFlowchartNode {
  id: string;
  label: string;
  kind?: string;
}

export interface StructuredFlowchartEdge {
  from: string;
  to: string;
  label?: string;
}

/**
 * Deterministically builds 100% valid, richly styled Mermaid `graph TD` syntax
 * from structured nodes and edges returned by Gemini.
 */
export function buildMermaidFromStructuredGraph(
  nodes: StructuredFlowchartNode[],
  edges: StructuredFlowchartEdge[]
): string {
  if (!nodes || nodes.length === 0) return '';

  const sanitizeId = (rawId: string, fallbackIdx: number): string => {
    const cleaned = rawId.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^_+/, '') || `N${fallbackIdx + 1}`;
    return safeNodeId(cleaned);
  };

  const idMap = new Map<string, string>();
  const validIds: string[] = [];
  const lines: string[] = ['graph TD'];
  const centerIds: string[] = [];
  const branchIds: string[] = [];
  const subIds: string[] = [];
  const researchIds: string[] = [];

  nodes.forEach((node, idx) => {
    const originalId = String(node.id || `N${idx + 1}`).trim();
    let mappedId = sanitizeId(originalId, idx);
    while (validIds.includes(mappedId)) {
      mappedId = `${mappedId}_${idx}`;
    }
    idMap.set(originalId, mappedId);
    idMap.set(mappedId, mappedId);
    validIds.push(mappedId);

    const safeText = cleanLabel(String(node.label || `Concept ${idx + 1}`));
    const kind = String(node.kind || 'detail').toLowerCase();

    if (kind === 'topic' || idx === 0 && kind !== 'branch' && kind !== 'decision') {
      lines.push(`    ${mappedId}([${safeText}])`);
      centerIds.push(mappedId);
    } else if (kind === 'branch') {
      lines.push(`    ${mappedId}([${safeText}])`);
      branchIds.push(mappedId);
    } else if (kind === 'decision') {
      lines.push(`    ${mappedId}{${safeText}}`);
      researchIds.push(mappedId);
    } else if (kind === 'evidence') {
      lines.push(`    ${mappedId}[(${safeText})]`);
      researchIds.push(mappedId);
    } else {
      lines.push(`    ${mappedId}[${safeText}]`);
      subIds.push(mappedId);
    }
  });

  const connectedTargets = new Set<string>();
  const rootId = validIds[0];
  connectedTargets.add(rootId);

  for (const edge of edges || []) {
    const fromId = idMap.get(String(edge.from || '').trim());
    const toId = idMap.get(String(edge.to || '').trim());
    if (!fromId || !toId || fromId === toId) continue;

    connectedTargets.add(toId);
    const edgeLabel = String(edge.label || '').trim();
    if (edgeLabel) {
      lines.push(`    ${fromId} -- ${cleanLabel(edgeLabel)} --> ${toId}`);
    } else {
      lines.push(`    ${fromId} --> ${toId}`);
    }
  }

  // Ensure no orphan nodes float disconnected
  for (const nid of validIds) {
    if (!connectedTargets.has(nid) && nid !== rootId) {
      lines.push(`    ${rootId} --> ${nid}`);
    }
  }

  lines.push('    classDef center fill:#fafaf9,stroke:#1c1917,stroke-width:2px;');
  lines.push('    classDef branch fill:#eff6ff,stroke:#2563eb,stroke-width:1px;');
  lines.push('    classDef subbranch fill:#f0fdf4,stroke:#16a34a,stroke-width:1px;');
  lines.push('    classDef research fill:#fff7ed,stroke:#ea580c,stroke-width:1px;');
  if (centerIds.length > 0) lines.push(`    class ${centerIds.join(',')} center;`);
  if (branchIds.length > 0) lines.push(`    class ${branchIds.join(',')} branch;`);
  if (subIds.length > 0) lines.push(`    class ${subIds.join(',')} subbranch;`);
  if (researchIds.length > 0) lines.push(`    class ${researchIds.join(',')} research;`);

  return lines.join('\n');
}

/**
 * Joins accidental multi-line node definitions (e.g. a newline inside `(["..."])`)
 * and splits semicolon-separated statements before line-by-line sanitization.
 */
function collapseMultilineNodes(raw: string): string {
  const rawLines = raw.split('\n');
  const mergedLines: string[] = [];
  let buffer = '';

  const hasUnclosedQuotesOrBrackets = (str: string): boolean => {
    const quotes = (str.match(/"/g) || []).length;
    if (quotes % 2 === 1) return true;
    const noQuoted = str.replace(/"[^"]*"/g, '""');
    const openSq = (noQuoted.match(/\[/g) || []).length;
    const closeSq = (noQuoted.match(/\]/g) || []).length;
    const openCu = (noQuoted.match(/\{/g) || []).length;
    const closeCu = (noQuoted.match(/\}/g) || []).length;
    return openSq > closeSq || openCu > closeCu;
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (buffer) {
      buffer += ' ' + trimmed;
      if (!hasUnclosedQuotesOrBrackets(buffer)) {
        mergedLines.push(buffer);
        buffer = '';
      }
    } else if (hasUnclosedQuotesOrBrackets(trimmed)) {
      buffer = trimmed;
    } else {
      mergedLines.push(trimmed);
    }
  }

  if (buffer) {
    mergedLines.push(buffer);
  }

  return mergedLines.join('\n');
}

/**
 * Auto-repairs or filters out malformed unclosed node shapes on a single line.
 */
function repairUnclosedNodeShapes(line: string): string | null {
  const noQuoted = line.replace(/"[^"]*"/g, '""');
  const unclosedStadium = line.match(/^(\s*[a-zA-Z0-9_]+)\s*\(\[([^\]]*)$/);
  if (unclosedStadium) {
    const id = safeNodeId(unclosedStadium[1].trim());
    return `${id}([${cleanLabel(unclosedStadium[2])}])`;
  }
  const unclosedCylinder = line.match(/^(\s*[a-zA-Z0-9_]+)\s*\[\(([^\)]*)$/);
  if (unclosedCylinder) {
    const id = safeNodeId(unclosedCylinder[1].trim());
    return `${id}[(${cleanLabel(unclosedCylinder[2])})]`;
  }
  const unclosedRect = line.match(/^(\s*[a-zA-Z0-9_]+)\s*\[([^\]]*)$/);
  if (unclosedRect) {
    const id = safeNodeId(unclosedRect[1].trim());
    return `${id}[${cleanLabel(unclosedRect[2])}]`;
  }
  const unclosedDiamond = line.match(/^(\s*[a-zA-Z0-9_]+)\s*\{([^\}]*)$/);
  if (unclosedDiamond) {
    const id = safeNodeId(unclosedDiamond[1].trim());
    return `${id}{${cleanLabel(unclosedDiamond[2])}}`;
  }

  const openSq = (noQuoted.match(/\[/g) || []).length;
  const closeSq = (noQuoted.match(/\]/g) || []).length;
  const openCu = (noQuoted.match(/\{/g) || []).length;
  const closeCu = (noQuoted.match(/\}/g) || []).length;
  if (openSq !== closeSq || openCu !== closeCu) {
    return null;
  }

  return line;
}

/**
 * Normalizes unquoted inline edge labels like `A -- leads to --> B` into `A -- "leads to" --> B`.
 */
function normalizeEdgeSyntax(line: string): string {
  // Pipe labels: A -->|Yes| B -> A -- "Yes" --> B
  let out = line.replace(/-->\|([^|]+)\|/g, (_m, lbl: string) => `-- ${cleanLabel(lbl)} -->`);
  out = out.replace(/-\.->\|([^|]+)\|/g, (_m, lbl: string) => `-. ${cleanLabel(lbl)} .->`);
  out = out.replace(/==>\|([^|]+)\|/g, (_m, lbl: string) => `== ${cleanLabel(lbl)} ==>`);

  // Unquoted `-- text -->` -> `-- "text" -->`
  out = out.replace(/\s--\s+([^"\n][^->\n]*?)\s+-->/g, (_m, lbl: string) => ` -- ${cleanLabel(lbl)} -->`);
  return out;
}

/**
 * Sanitizes and repairs raw Mermaid syntax generated by LLMs.
 */
export function sanitizeMermaid(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  // Split semicolon-separated statements (outside quotes) onto separate lines
  const splitSemi = raw
    .replace(/;\s*(?=(?:[^"]*"[^"]*")*[^"]*$)/g, '\n')
    .replace(/^(?:graph|flowchart)\s+TD\s+/i, 'graph TD\n');
  const collapsed = collapseMultilineNodes(splitSemi);
  const lines = collapsed.split('\n');
  const cleaned: string[] = [];

  for (const line of lines) {
    let l = line.trim();
    if (!l) continue;
    if (l.startsWith('```')) continue;

    l = normalizeEdgeSyntax(l);

    // Fix prompt typo: C[Label])) -> C[Label]
    l = l.replace(/([^\(\[])\[([^\]]+)\]\)+/g, '$1[$2]');

    if (
      !l.startsWith('graph ') &&
      !l.startsWith('flowchart ') &&
      !l.startsWith('subgraph ') &&
      l !== 'end' &&
      !l.startsWith('classDef ') &&
      !l.startsWith('class ') &&
      !l.startsWith('style ')
    ) {
      const repairedLine = repairUnclosedNodeShapes(l);
      if (!repairedLine) continue;
      l = repairedLine;
    }

    // 1. Cylinder: A[( ... )] -> A[("...")]
    l = l.replace(/(\b[a-zA-Z0-9_]+)\s*\[\(\s*(.*?)\s*\)\]/g, (_m: string, id: string, label: string) => {
      return `${safeNodeId(id)}[(${cleanLabel(label)})]`;
    });

    // 2. Stadium: A([ ... ]) -> A(["..."])
    l = l.replace(/(\b[a-zA-Z0-9_]+)\s*\(\[\s*(.*?)\s*\]\)/g, (_m: string, id: string, label: string) => {
      return `${safeNodeId(id)}([${cleanLabel(label)}])`;
    });

    // 3. Circle: A(( ... )) -> A(("..."))
    l = l.replace(/(\b[a-zA-Z0-9_]+)\s*\(\(\s*(.*?)\s*\)\)/g, (_m: string, id: string, label: string) => {
      return `${safeNodeId(id)}((${cleanLabel(label)}))`;
    });

    // 4. Diamond: A{ ... } -> A{"..."}
    l = l.replace(/(\b[a-zA-Z0-9_]+)\s*\{\s*(.*?)\s*\}/g, (_m: string, id: string, label: string) => {
      return `${safeNodeId(id)}{${cleanLabel(label)}}`;
    });

    // 5. Standard Rectangle: A[ ... ] -> A["..."]
    l = l.replace(/(\b[a-zA-Z0-9_]+)\s*\[\s*(.*?)\s*\](?!\))/g, (m: string, id: string, label: string) => {
      if (label.startsWith('(') && label.endsWith(')')) return m;
      if (id.toLowerCase() === 'subgraph') return m;
      return `${safeNodeId(id)}[${cleanLabel(label)}]`;
    });

    if (l.startsWith('classDef') && !l.endsWith(';')) {
      l += ';';
    }

    cleaned.push('    ' + l);
  }

  let result = cleaned.join('\n');
  if (!result.includes('graph TD') && !result.includes('flowchart TD')) {
    result = 'graph TD\n' + result;
  }
  return result;
}

/**
 * Progressive repair pass if a complex/merged Mermaid diagram fails initial rendering.
 */
export function repairMermaidForRetry(code: string): string {
  const sanitized = sanitizeMermaid(code);
  const lines = sanitized.split('\n');
  const repaired: string[] = [];

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    if (
      line.startsWith('classDef ') ||
      line.startsWith('class ') ||
      line.startsWith('style ') ||
      line.startsWith('linkStyle ')
    ) {
      continue;
    }

    line = line.replace(/"([^"]*)"/g, (_m, inner: string) => {
      const safe = inner
        .replace(/[\[\]\{\}\(\);#&<>]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return `"${safe || 'Concept'}"`;
    });

    if (
      !line.startsWith('graph ') &&
      !line.startsWith('flowchart ') &&
      !line.startsWith('subgraph ') &&
      line !== 'end'
    ) {
      const checked = repairUnclosedNodeShapes(line);
      if (!checked) continue;
      line = checked;
    }

    repaired.push(
      line.startsWith('graph ') || line.startsWith('flowchart ') || line.startsWith('subgraph ') || line === 'end'
        ? line
        : `    ${line}`
    );
  }

  return repaired.join('\n');
}

/**
 * Extracts balanced `subgraph ... end` blocks line-by-line (never breaking on the word "end" inside quotes).
 */
export function extractSubgraphBlocks(code: string): string[] {
  const lines = code.split('\n');
  const blocks: string[] = [];
  let activeBlock: string[] | null = null;
  let depth = 0;

  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('subgraph ')) {
      if (!activeBlock) activeBlock = [];
      depth += 1;
      activeBlock.push(line);
    } else if (activeBlock) {
      activeBlock.push(line);
      if (t === 'end') {
        depth -= 1;
        if (depth <= 0) {
          blocks.push(activeBlock.join('\n'));
          activeBlock = null;
          depth = 0;
        }
      }
    }
  }

  return blocks;
}

/**
 * Counts distinct Mermaid node definitions in a flowchart string.
 */
export function countMermaidNodes(code: string): number {
  if (!code) return 0;
  const matches = code.match(/\b[a-zA-Z0-9_]+(?=\(\[|\[|\{|\(\[\(|\(\()/g) || [];
  const filtered = matches.filter((id) => !id.startsWith('sec_'));
  return new Set(filtered).size;
}

const ARROW_TARGET_REGEX = /(?:-->|-\.->|==>|--\s*"[^"]*"\s*-->|-\.\s*"[^"]*"\s*\.->|==\s*"[^"]*"\s*==>)\s*([a-zA-Z0-9_]+)/g;

/**
 * Safely merges multiple Mermaid flowchart strings under a Root node,
 * grouping each section into a labeled subgraph arranged in a balanced 2-column vertical flow
 * so large 40-100+ page book diagrams stay readable instead of fanning out 5,000px wide.
 */
export function mergeMermaidFlowcharts(
  charts: string[],
  title: string,
  sectionLabels?: string[]
): string {
  if (!charts || charts.length === 0) return '';
  if (charts.length === 1) return sanitizeMermaid(charts[0]);

  const classDefs = new Set<string>();
  classDefs.add('classDef center fill:#fafaf9,stroke:#1c1917,stroke-width:2px;');
  classDefs.add('classDef branch fill:#eff6ff,stroke:#2563eb,stroke-width:1px;');
  classDefs.add('classDef subbranch fill:#f0fdf4,stroke:#16a34a,stroke-width:1px;');
  classDefs.add('classDef research fill:#fff7ed,stroke:#ea580c,stroke-width:1px;');

  let combinedSections = '';
  let combinedStyles = '';
  const sectionConnections: { sgId: string; firstNode: string; lastNode: string; label: string }[] = [];

  charts.forEach((rawChart, index) => {
    const chart = sanitizeMermaid(rawChart);
    const prefix = `c${index}_`;
    const sgId = `sec_${index}`;
    const rawLabel = sectionLabels?.[index] || `Part ${index + 1}`;
    const cleanSectionLabel = rawLabel.replace(/[\[\]\(\)\{\}"']/g, '').trim();
    const lines = chart.split('\n');

    // 1. Identify real structural node IDs in this chunk (checking both start and all arrow targets)
    const nodeIds = new Set<string>();
    lines.forEach((line) => {
      const t = line.trim();
      if (
        !t ||
        t.startsWith('graph ') ||
        t.startsWith('flowchart ') ||
        t.startsWith('classDef ') ||
        t.startsWith('class ') ||
        t.startsWith('style ') ||
        t.startsWith('click ') ||
        t.startsWith('subgraph ') ||
        t === 'end'
      ) {
        return;
      }

      const startMatch = t.match(/^([a-zA-Z0-9_]+)\s*(?:\[|\(|\{|\>|\s*--|\s*-\.|\s*==|\s*&)/);
      if (startMatch && !RESERVED_NODE_IDS.has(startMatch[1].toLowerCase())) {
        nodeIds.add(startMatch[1]);
      }

      for (const tm of t.matchAll(ARROW_TARGET_REGEX)) {
        if (!RESERVED_NODE_IDS.has(tm[1].toLowerCase())) {
          nodeIds.add(tm[1]);
        }
      }
    });

    let firstNode = '';
    let lastNode = '';
    let sectionBody = '';

    lines.forEach((line) => {
      let t = line.trim();
      if (
        !t ||
        t.startsWith('graph ') ||
        t.startsWith('flowchart ') ||
        t.startsWith('classDef ') ||
        t.startsWith('subgraph ') ||
        t === 'end'
      ) {
        return;
      }

      // Prefix node at start of line
      t = t.replace(/^([a-zA-Z0-9_]+)(\s*(?:\[|\(|\{|\>|\s*--|\s*-\.|\s*==))/, (m: string, id: string, rest: string) => {
        if (nodeIds.has(id)) {
          return `${prefix}${id}${rest}`;
        }
        return m;
      });

      // Prefix node after arrow
      t = t.replace(
        /((?:-->|-\.->|==>|--\s*"[^"]*"\s*-->|-\.\s*"[^"]*"\s*\.->|==\s*"[^"]*"\s*==>)\s*)([a-zA-Z0-9_]+)/g,
        (m: string, arrow: string, id: string) => {
          if (nodeIds.has(id)) {
            return `${arrow}${prefix}${id}`;
          }
          return m;
        }
      );

      // Prefix in class statements — only keep valid nodes
      if (t.startsWith('class ')) {
        const clsMatch = t.match(/^class\s+([^;]+?)\s+([a-zA-Z0-9_]+);?$/);
        if (clsMatch) {
          const validNodes = clsMatch[1]
            .split(',')
            .map((n) => n.trim())
            .filter((n) => nodeIds.has(n))
            .map((n) => `${prefix}${n}`);
          if (validNodes.length > 0) {
            combinedStyles += `    class ${validNodes.join(',')} ${clsMatch[2]};\n`;
          }
        }
        return;
      }

      // Prefix in style statements
      if (t.startsWith('style ')) {
        const stMatch = t.match(/^style\s+([a-zA-Z0-9_]+)\s+(.+)$/);
        if (stMatch && nodeIds.has(stMatch[1])) {
          combinedStyles += `    style ${prefix}${stMatch[1]} ${stMatch[2]}\n`;
        }
        return;
      }

      // Prefix in click statements
      if (t.startsWith('click ')) {
        t = t.replace(/^click\s+([a-zA-Z0-9_]+)/, (_m: string, id: string) => {
          return `click ${prefix}${id}`;
        });
        combinedStyles += '    ' + t + '\n';
        return;
      }

      const startMatch = t.match(/^([a-zA-Z0-9_]+)/);
      if (startMatch) {
        if (!firstNode) firstNode = startMatch[1];
        lastNode = startMatch[1];
      }

      sectionBody += '        ' + t + '\n';
    });

    if (sectionBody.trim() && firstNode) {
      combinedSections += `    subgraph ${sgId}["📘 ${cleanSectionLabel}"]\n${sectionBody}    end\n\n`;
      sectionConnections.push({ sgId, firstNode, lastNode: lastNode || firstNode, label: cleanSectionLabel });
    }
  });

  let merged = 'graph TD\n';
  classDefs.forEach((def) => (merged += '    ' + def + '\n'));
  merged += '\n';

  const cleanTitle = (title || 'Study Guide').replace(/[\[\]\(\)\{\}"']/g, '');
  merged += `    Root(["🎯 ${cleanTitle}"])\n`;
  merged += `    class Root center;\n`;

  // Arrange subgraphs in a balanced 2-column vertical progression instead of a 5,000px horizontal fan
  sectionConnections.forEach((conn, idx) => {
    if (idx < 2) {
      merged += `    Root -- "${conn.label}" --> ${conn.firstNode}\n`;
    } else {
      const parentConn = sectionConnections[idx - 2];
      merged += `    ${parentConn.firstNode} -. "${conn.label}" .-> ${conn.firstNode}\n`;
    }
  });

  merged += '\n' + combinedSections + combinedStyles;
  return merged;
}

/**
 * Generates a clean, guaranteed-to-render fallback flowchart.
 */
export function createFallbackMermaid(title: string): string {
  const cleanTitle = (title || 'Study Guide').replace(/[\[\]\(\)\{\}"']/g, '');
  return `graph TD
    classDef center fill:#fafaf9,stroke:#1c1917,stroke-width:2px;
    classDef branch fill:#eff6ff,stroke:#2563eb,stroke-width:1px;
    classDef subbranch fill:#f0fdf4,stroke:#16a34a,stroke-width:1px;

    Root(["🎯 ${cleanTitle}"])
    class Root center;

    B1(["📖 Overview"])
    B2(["💡 Core Concepts"])
    B3(["📝 Key Summary"])
    class B1,B2,B3 branch;

    Root --> B1
    Root --> B2
    Root --> B3

    S1["Key definitions and principles"]
    S2["Practical applications and workflow"]
    S3["Crucial takeaways and review"]
    class S1,S2,S3 subbranch;

    B1 --> S1
    B2 --> S2
    B3 --> S3
`;
}
