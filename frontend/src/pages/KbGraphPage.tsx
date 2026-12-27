import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box,
  Card,
  CardContent,
  Chip,
  MenuItem,
  Slider,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { kbIndex } from '@/services/kb-service';

interface GraphNode {
  id: string;
  label: string;
  sublabel: string;
  kind: 'hub' | 'domain' | 'doc' | 'ficha';
  x: number;
  y: number;
  r: number;
  route: string;
}

interface GraphEdge {
  from: string;
  to: string;
}

export const KbGraphPage: React.FC = () => {
  const theme = useTheme();
  const navigate = useNavigate();
  const [scope, setScope] = useState<string>('global');
  const [capability, setCapability] = useState<string>('all');
  const [zoom, setZoom] = useState<number>(1);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const scopeCapabilities = useMemo(() => {
    if (scope === 'global') return [];
    const dom = kbIndex.domains.find((d) => d.code === scope);
    return dom ? dom.capabilities : [];
  }, [scope]);

  const { nodes, edges } = useMemo(() => {
    const cx = 460;
    const cy = 285;
    const nodeList: GraphNode[] = [];
    const edgeList: GraphEdge[] = [];

    if (scope === 'global') {
      nodeList.push({
        id: 'hub-inicio',
        label: 'Inicio · Mapa',
        sublabel: `${kbIndex.stats.fichas} fichas · ${kbIndex.stats.docs} docs`,
        kind: 'hub',
        x: cx,
        y: cy,
        r: 26,
        route: '/conocimiento/doc/mapa-funcional',
      });

      kbIndex.domains.forEach((dom, idx) => {
        const angle = (idx / kbIndex.domains.length) * Math.PI * 2 - Math.PI / 2;
        const dx = cx + Math.cos(angle) * 195;
        const dy = cy + Math.sin(angle) * 170;
        const domNodeId = `dom-${dom.code}`;
        nodeList.push({
          id: domNodeId,
          label: `[${dom.code}] ${dom.name.split(' ')[0]}`,
          sublabel: `${dom.name} (${dom.fichasCount} fichas, ${dom.cliCount} CLI, ${dom.restCount} REST)`,
          kind: 'domain',
          x: dx,
          y: dy,
          r: 17,
          route: `/conocimiento/fichas?dominio=${dom.code}`,
        });
        edgeList.push({ from: 'hub-inicio', to: domNodeId });

        if (dom.guideId) {
          const gx = cx + Math.cos(angle - 0.14) * 268;
          const gy = cy + Math.sin(angle - 0.14) * 235;
          const gId = `doc-${dom.guideId}`;
          nodeList.push({
            id: gId,
            label: `Guía ${dom.code}`,
            sublabel: `Guía de operación dominio ${dom.code}`,
            kind: 'doc',
            x: gx,
            y: gy,
            r: 9,
            route: `/conocimiento/doc/${dom.guideId}`,
          });
          edgeList.push({ from: domNodeId, to: gId });
        }
      });
    } else {
      const dom = kbIndex.domains.find((d) => d.code === scope);
      if (dom) {
        const domId = `dom-${dom.code}`;
        nodeList.push({
          id: domId,
          label: `[${dom.code}] ${dom.name}`,
          sublabel: `${dom.fichasCount} fichas · ${dom.cliCount} CLI · ${dom.restCount} REST`,
          kind: 'hub',
          x: cx,
          y: cy,
          r: 24,
          route: `/conocimiento/fichas?dominio=${dom.code}`,
        });

        const domainDocs = [
          dom.guideId ? { id: dom.guideId, label: `Guía ${dom.code}` } : null,
          dom.inventoryId ? { id: dom.inventoryId, label: `Inventario ${dom.code}` } : null,
          dom.catalogId ? { id: dom.catalogId, label: `Catálogo ${dom.code}` } : null,
        ].filter(Boolean) as { id: string; label: string }[];

        domainDocs.forEach((doc, idx) => {
          const angle = (idx / Math.max(1, domainDocs.length)) * Math.PI * 2 - Math.PI / 2;
          const nId = `doc-${doc.id}`;
          nodeList.push({
            id: nId,
            label: doc.label,
            sublabel: 'Documento del vault Obsidian',
            kind: 'doc',
            x: cx + Math.cos(angle) * 105,
            y: cy + Math.sin(angle) * 95,
            r: 13,
            route: `/conocimiento/doc/${doc.id}`,
          });
          edgeList.push({ from: domId, to: nId });
        });

        const fichas = kbIndex.fichas.filter(
          (f) => f.dominioCode === scope && (capability === 'all' || f.capacidad === capability),
        );
        fichas.forEach((f, idx) => {
          const ringIdx = idx < 18 ? 0 : idx < 42 ? 1 : 2;
          const ring = ringIdx === 0 ? 175 : ringIdx === 1 ? 230 : 276;
          const ringStart = ringIdx === 0 ? 0 : ringIdx === 1 ? 18 : 42;
          const ringCap = ringIdx === 0 ? 18 : ringIdx === 1 ? 24 : Math.max(1, fichas.length - 42);
          const ringTotal = Math.min(ringCap, fichas.length - ringStart);
          const posInRing = idx - ringStart;
          const angle = (posInRing / Math.max(1, ringTotal)) * Math.PI * 2 + ringIdx * 0.14;
          const fId = `ficha-${f.id}`;
          nodeList.push({
            id: fId,
            label: f.id.replace('MNE-FUN-', ''),
            sublabel: `${f.id} — ${f.tarea} (${f.capacidad})`,
            kind: 'ficha',
            x: cx + Math.cos(angle) * ring,
            y: cy + Math.sin(angle) * (ring * 0.88),
            r: 7.5,
            route: `/conocimiento/ficha/${f.id}`,
          });
          edgeList.push({ from: domId, to: fId });
        });
      }
    }

    return { nodes: nodeList, edges: edgeList };
  }, [scope, capability]);

  const hoveredNode = nodes.find((n) => n.id === hoveredId) ?? null;

  const nodeColor = (kind: GraphNode['kind']) => {
    if (kind === 'hub') return theme.palette.primary.main;
    if (kind === 'domain') return theme.palette.secondary.main;
    if (kind === 'doc') return theme.palette.warning.main;
    return theme.palette.info.main;
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Grafo de conocimiento (Vista Obsidian)</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Explora visualmente los 10 dominios, sus guías y sus fichas MNE-FUN. Haz clic en cualquier nodo para abrirlo.
          </Typography>
        </Box>
        <Stack direction="row" spacing={2} alignItems="center">
          <TextField
            select
            size="small"
            label="Enfoque del grafo"
            value={scope}
            onChange={(e) => {
              setScope(e.target.value);
              setCapability('all');
            }}
            sx={{ minWidth: 240 }}
          >
            <MenuItem value="global">Mapa global (10 dominios + guías)</MenuItem>
            {kbIndex.domains.map((d) => (
              <MenuItem key={d.code} value={d.code}>
                [{d.code}] {d.name} ({d.fichasCount} fichas)
              </MenuItem>
            ))}
          </TextField>
          {scope !== 'global' && scopeCapabilities.length > 0 && (
            <TextField
              select
              size="small"
              label="Capacidad"
              value={capability}
              onChange={(e) => setCapability(e.target.value)}
              sx={{ minWidth: 200 }}
            >
              <MenuItem value="all">Todas las capacidades</MenuItem>
              {scopeCapabilities.map((c) => (
                <MenuItem key={c} value={c}>{c}</MenuItem>
              ))}
            </TextField>
          )}
          <Box sx={{ width: 120 }}>
            <Typography variant="caption" color="text.secondary">Zoom {Math.round(zoom * 100)}%</Typography>
            <Slider size="small" min={0.75} max={1.5} step={0.05} value={zoom} onChange={(_, v) => setZoom(v as number)} />
          </Box>
        </Stack>
      </Stack>

      <Card>
        <CardContent>
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mb: 1.5 }}>
            <Chip label="Hub / Dominio" size="small" sx={{ bgcolor: 'primary.main', color: '#fff' }} />
            <Chip label="Dominios" size="small" sx={{ bgcolor: 'secondary.main', color: '#fff' }} />
            <Chip label="Guías / Inventarios" size="small" sx={{ bgcolor: 'warning.main', color: '#fff' }} />
            <Chip label="Fichas MNE-FUN" size="small" sx={{ bgcolor: 'info.main', color: '#fff' }} />
            <Typography variant="body2" color="text.secondary" sx={{ ml: 'auto !important' }}>
              {hoveredNode ? hoveredNode.sublabel : 'Pasa el cursor sobre un nodo o haz clic para navegar'}
            </Typography>
          </Stack>

          <Box
            sx={{
              width: '100%',
              overflow: 'auto',
              borderRadius: 2,
              border: 1,
              borderColor: 'divider',
              bgcolor: theme.palette.mode === 'light' ? '#F7F7F4' : '#0E1318',
            }}
          >
            <svg viewBox="0 0 920 570" style={{ width: `${zoom * 100}%`, minHeight: 500, display: 'block' }}>
              {edges.map((e, i) => {
                const a = nodes.find((n) => n.id === e.from);
                const b = nodes.find((n) => n.id === e.to);
                if (!a || !b) return null;
                const highlight = hoveredId === a.id || hoveredId === b.id;
                return (
                  <line
                    key={i}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={highlight ? theme.palette.primary.main : theme.palette.divider}
                    strokeWidth={highlight ? 2 : 1.1}
                    strokeOpacity={highlight ? 0.9 : 0.65}
                  />
                );
              })}
              {nodes.map((n) => {
                const active = hoveredId === n.id;
                return (
                  <g
                    key={n.id}
                    style={{ cursor: 'pointer' }}
                    onMouseEnter={() => setHoveredId(n.id)}
                    onMouseLeave={() => setHoveredId(null)}
                    onClick={() => navigate(n.route)}
                  >
                    <circle
                      cx={n.x}
                      cy={n.y}
                      r={active ? n.r + 3 : n.r}
                      fill={nodeColor(n.kind)}
                      stroke={theme.palette.background.paper}
                      strokeWidth={2}
                    />
                    <text
                      x={n.x}
                      y={n.y + n.r + 13}
                      textAnchor="middle"
                      fill={theme.palette.text.primary}
                      fontSize={n.kind === 'ficha' ? 9.5 : 11}
                      fontWeight={n.kind === 'hub' || active ? 700 : 500}
                    >
                      {n.label}
                    </text>
                  </g>
                );
              })}
            </svg>
          </Box>
        </CardContent>
      </Card>
    </Stack>
  );
};
