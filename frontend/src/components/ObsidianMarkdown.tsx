import React, { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import Box from '@mui/material/Box';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { alpha, useTheme } from '@mui/material/styles';
import { AlertTriangle, Info, Lightbulb, ShieldAlert } from 'lucide-react';
import { resolveWikilinkTarget } from '@/services/kb-service';

interface ObsidianMarkdownProps {
  markdown: string;
}

function slugHeading(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function preprocessObsidianSyntax(raw: string): string {
  // Convert Obsidian wikilinks [[Target|Label]], [[Target]], and in-page [[#Section|Label]]
  return raw.replace(/\[\[([^\]]+)\]\]/g, (_match, inner: string) => {
    const parts = inner.split('|');
    const target = parts[0].trim();
    const label = (parts[1] ?? parts[0].replace(/^#/, '').split('#')[0]).trim();
    if (target.startsWith('#')) {
      const anchor = slugHeading(target.slice(1));
      return `[${label}](#${anchor})`;
    }
    const encoded = encodeURIComponent(target);
    return `[${label}](obsidian-note://${encoded})`;
  });
}

function extractText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return '';
}

export const ObsidianMarkdown: React.FC<ObsidianMarkdownProps> = ({ markdown }) => {
  const theme = useTheme();
  const navigate = useNavigate();

  const processed = useMemo(() => preprocessObsidianSyntax(markdown), [markdown]);

  const calloutMeta = (kind: string) => {
    const k = kind.toLowerCase();
    if (k === 'tip' || k === 'hint') {
      return {
        color: theme.palette.secondary.main,
        bg: alpha(theme.palette.secondary.main, 0.08),
        icon: <Lightbulb size={16} />,
      };
    }
    if (k === 'warning' || k === 'caution' || k === 'attention') {
      return {
        color: theme.palette.warning.main,
        bg: alpha(theme.palette.warning.main, 0.1),
        icon: <AlertTriangle size={16} />,
      };
    }
    if (k === 'danger' || k === 'error' || k === 'important') {
      return {
        color: theme.palette.error.main,
        bg: alpha(theme.palette.error.main, 0.08),
        icon: <ShieldAlert size={16} />,
      };
    }
    return {
      color: theme.palette.primary.main,
      bg: alpha(theme.palette.primary.main, 0.07),
      icon: <Info size={16} />,
    };
  };

  return (
    <Box
      sx={{
        '& h1': { fontSize: '1.55rem', fontWeight: 800, mt: 0, mb: 1.5, letterSpacing: '-0.02em' },
        '& h2': {
          fontSize: '1.18rem',
          fontWeight: 700,
          mt: 3,
          mb: 1.25,
          pb: 0.6,
          borderBottom: `1px solid ${theme.palette.divider}`,
          scrollMarginTop: 84,
        },
        '& h3': { fontSize: '1.02rem', fontWeight: 700, mt: 2.25, mb: 0.75, scrollMarginTop: 84 },
        '& p': { mt: 0, mb: 1.4, lineHeight: 1.72, color: 'text.primary' },
        '& ul, & ol': { pl: 2.5, mb: 1.5, '& li': { mb: 0.55, lineHeight: 1.65 } },
        '& code': {
          fontFamily: '"JetBrains Mono", "IBM Plex Mono", monospace',
          fontSize: '0.82rem',
          px: 0.65,
          py: 0.18,
          borderRadius: 1,
          bgcolor: theme.palette.mode === 'light' ? '#EFEFEA' : alpha('#FFFFFF', 0.08),
          color: theme.palette.mode === 'light' ? theme.palette.primary.dark : theme.palette.primary.light,
        },
        '& pre': {
          p: 1.75,
          borderRadius: 2,
          overflowX: 'auto',
          bgcolor: theme.palette.mode === 'light' ? '#1B2026' : '#0B0F14',
          color: '#EEF2F6',
          '& code': { bgcolor: 'transparent', color: 'inherit', p: 0 },
        },
        '& table': {
          width: '100%',
          borderCollapse: 'collapse',
          my: 2,
          display: 'block',
          overflowX: 'auto',
          fontSize: '0.85rem',
        },
        '& th, & td': {
          borderBottom: `1px solid ${theme.palette.divider}`,
          borderRight: `1px solid ${alpha(theme.palette.divider, 0.5)}`,
          px: 1.4,
          py: 0.9,
          textAlign: 'left',
          verticalAlign: 'top',
          '&:last-child': { borderRight: 'none' },
        },
        '& th': {
          bgcolor: theme.palette.mode === 'light' ? '#EFEFEA' : alpha('#FFFFFF', 0.05),
          fontWeight: 700,
          color: 'text.secondary',
        },
      }}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => url}
        components={{
          h2: ({ children }) => <h2 id={slugHeading(extractText(children))}>{children}</h2>,
          h3: ({ children }) => <h3 id={slugHeading(extractText(children))}>{children}</h3>,
          blockquote: ({ children }) => {
            const rawText = extractText(children).trim();
            const calloutMatch = rawText.match(/^\[!([a-zA-Z]+)\]\s*([^\n]*)/);
            if (calloutMatch) {
              const kind = calloutMatch[1];
              const title = calloutMatch[2] || kind;
              const style = calloutMeta(kind);
              return (
                <Box
                  sx={{
                    my: 2,
                    px: 2,
                    py: 1.4,
                    borderRadius: 2,
                    borderLeft: `4px solid ${style.color}`,
                    bgcolor: style.bg,
                  }}
                >
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, color: style.color, mb: 0.5 }}>
                    {style.icon}
                    <Typography variant="subtitle2" sx={{ fontWeight: 700, color: 'inherit' }}>
                      {title}
                    </Typography>
                  </Box>
                  <Box
                    sx={{
                      fontSize: '0.9rem',
                      '& p': { mb: 0.5 },
                      '& p:last-child': { mb: 0 },
                    }}
                  >
                    {React.Children.map(children, (child, idx) => {
                      if (idx === 0 && React.isValidElement<{ children?: React.ReactNode }>(child)) {
                        const txt = extractText(child.props.children);
                        const stripped = txt.replace(/^\[![a-zA-Z]+\][^\n]*\n?/, '');
                        return stripped.trim() ? <p>{stripped}</p> : null;
                      }
                      return child;
                    })}
                  </Box>
                </Box>
              );
            }
            return (
              <Box
                component="blockquote"
                sx={{
                  m: 0,
                  my: 2,
                  px: 2,
                  py: 1.25,
                  borderRadius: 1.5,
                  borderLeft: `3px solid ${theme.palette.primary.main}`,
                  bgcolor: alpha(theme.palette.primary.main, 0.05),
                  '& p:last-child': { mb: 0 },
                }}
              >
                {children}
              </Box>
            );
          },
          a: ({ href, children }) => {
            if (href && href.startsWith('obsidian-note://')) {
              const target = decodeURIComponent(href.replace('obsidian-note://', ''));
              const resolved = resolveWikilinkTarget(target);
              if (resolved) {
                return (
                  <Link
                    component="button"
                    type="button"
                    onClick={() => navigate(resolved.route)}
                    underline="hover"
                    sx={{
                      fontWeight: 600,
                      color: 'primary.main',
                      textAlign: 'left',
                      verticalAlign: 'baseline',
                      fontSize: 'inherit',
                      fontFamily: 'inherit',
                    }}
                  >
                    {children}
                  </Link>
                );
              }
              return (
                <Box component="span" sx={{ fontWeight: 600, color: 'text.secondary' }}>
                  {children}
                </Box>
              );
            }
            if (href && href.startsWith('#')) {
              return (
                <Link
                  href={href}
                  underline="hover"
                  color="secondary.main"
                  sx={{ fontWeight: 600 }}
                  onClick={(e) => {
                    e.preventDefault();
                    const el = document.getElementById(href.slice(1));
                    if (el) el.scrollIntoView({ behavior: 'smooth' });
                  }}
                >
                  {children}
                </Link>
              );
            }
            return (
              <Link href={href} target="_blank" rel="noopener noreferrer" underline="hover" color="primary.main">
                {children}
              </Link>
            );
          },
        }}
      >
        {processed}
      </ReactMarkdown>
    </Box>
  );
};
