import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import AppBar from '@mui/material/AppBar';
import Avatar from '@mui/material/Avatar';
import Badge from '@mui/material/Badge';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Toolbar from '@mui/material/Toolbar';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { alpha, useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import {
  Activity,
  BookOpen,
  Bot,
  Boxes,
  Building2,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Compass,
  FileSpreadsheet,
  FileText,
  FolderKanban,
  GitBranch,
  Landmark,
  LayoutDashboard,
  Menu,
  Moon,
  Receipt,
  RefreshCw,
  Scale,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Terminal,
  UserCheck,
  Users,
  Wallet,
  Webhook,
  Eye,
  KeyRound,
  ScanText,
  Briefcase,
} from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { useThemeMode } from '@/theme';
import { kbIndex } from '@/services/kb-service';
import { USER_PROFILES, type UserProfileId } from '@/config/profiles';
import { CommandPalette } from '@/components/CommandPalette';
import { ListsNotRead } from '@/components/ListsNotRead';

const NAV_WIDTH = 282;
const MINI_WIDTH = 80;

interface NavItem {
  title: string;
  path: string;
  icon: React.ReactNode;
  badge?: string | number;
}

interface NavSection {
  subheader: string;
  items: NavItem[];
}

export const DashboardLayout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const theme = useTheme();
  const isDesktop = useMediaQuery(theme.breakpoints.up('lg'));
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const { mode, toggleMode } = useThemeMode();
  const location = useLocation();
  const navigate = useNavigate();
  const {
    apiConfig,
    liveSyncing,
    syncFromLiveApi,
    entities,
    activeEntity,
    setActiveEntityId,
    aiDrafts,
    aiQuestions,
    ruleProposals,
    ocrDocuments,
    counted,
    activeProfileId,
    activeProfile,
    setActiveProfileId,
    setCommandPaletteOpen,
  } = useApp();

  const draftsPending = aiDrafts.filter((d) => d.status === 'pending_review').length;
  const questionsPending = aiQuestions.filter((q) => q.status === 'pending').length;
  const pendingDraftsCount = counted(draftsPending, 'drafts');
  const pendingQuestionsCount = counted(questionsPending, 'questions');
  const pendingAiCount = counted(draftsPending + questionsPending, 'drafts', 'questions');
  const pendingApprovalsTotal = counted(
    draftsPending +
      ruleProposals.filter((r) => r.status === 'pending_approval').length +
      ocrDocuments.filter((o) => o.status === 'pending_approval').length,
    'drafts', 'proposals', 'ocr',
  );

  const handleProfileChange = (nextId: UserProfileId) => {
    setActiveProfileId(nextId);
    const target = USER_PROFILES.find((p) => p.id === nextId);
    if (target) navigate(target.homeRoute);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setCommandPaletteOpen]);

  const sections: NavSection[] = (() => {
    const profileSwitchSection: NavSection = {
      subheader: 'Perfiles de Usuario (6 Roles)',
      items: [
        { title: 'Centro de Perfiles (SoD)', path: '/perfiles', icon: <UserCheck size={19} /> },
      ],
    };

    if (activeProfileId === 'capturista') {
      return [
        {
          subheader: 'Perfil 1 · Captura Manual',
          items: [
            { title: 'Mesa de Captura Rápida', path: '/perfil/capturista', icon: <Scale size={19} /> },
            { title: 'Contabilidad y Catálogo', path: '/contabilidad', icon: <BookOpen size={19} /> },
            { title: 'Clientes y Proveedores', path: '/comercial', icon: <Receipt size={19} /> },
            { title: 'Activos e Inventario', path: '/activos', icon: <Boxes size={19} /> },
          ],
        },
        {
          subheader: 'Consulta y Referencia',
          items: [
            { title: 'Fichas MNE-FUN', path: '/conocimiento/fichas', icon: <FolderKanban size={19} /> },
            { title: 'Cambiar de Perfil', path: '/perfiles', icon: <UserCheck size={19} /> },
          ],
        },
      ];
    }

    if (activeProfileId === 'configurador') {
      return [
        {
          subheader: 'Perfil 2 · Autoclasificación',
          items: [
            { title: 'Motor de Reglas Bulk', path: '/perfil/configurador', icon: <SlidersHorizontal size={19} /> },
            { title: 'Fiscal, Reglas y Lotes XML', path: '/fiscal', icon: <FileText size={19} /> },
            { title: 'Bancos y Cotejo', path: '/bancos', icon: <Landmark size={19} /> },
            { title: 'Precedentes y Aclaraciones', path: '/asistencia-ia', icon: <Bot size={19} />, badge: pendingQuestionsCount || undefined },
          ],
        },
        {
          subheader: 'Políticas y CLI',
          items: [
            { title: '153 Políticas Configurables', path: '/conocimiento/guias?tab=politicas', icon: <BookOpen size={19} /> },
            { title: 'Constructor CLI', path: '/herramientas/cli', icon: <Terminal size={19} /> },
            { title: 'Cambiar de Perfil', path: '/perfiles', icon: <UserCheck size={19} /> },
          ],
        },
      ];
    }

    if (activeProfileId === 'ingesta_ocr') {
      return [
        {
          subheader: 'Perfil 3 · Ingesta PDF / OCR',
          items: [
            { title: 'Carga PDF y OCR', path: '/perfil/ingesta-ocr', icon: <ScanText size={19} />, badge: counted(ocrDocuments.filter((o) => o.status === 'ocr_ready').length, 'ocr') || undefined },
            { title: 'Extractos Bancarios', path: '/bancos', icon: <Landmark size={19} /> },
            { title: 'Bandeja XML CFDI', path: '/fiscal', icon: <FileText size={19} /> },
          ],
        },
        {
          subheader: 'Ayuda',
          items: [
            { title: 'Fichas de Referencia', path: '/conocimiento/fichas', icon: <FolderKanban size={19} /> },
            { title: 'Cambiar de Perfil', path: '/perfiles', icon: <UserCheck size={19} /> },
          ],
        },
      ];
    }

    if (activeProfileId === 'autorizador') {
      return [
        {
          subheader: 'Perfil 4 · Autorizador Único',
          items: [
            { title: 'Centro 4 Ojos y Llaves', path: '/perfil/autorizador', icon: <KeyRound size={19} />, badge: pendingApprovalsTotal || undefined },
            { title: 'Borradores IA', path: '/asistencia-ia', icon: <Bot size={19} />, badge: pendingDraftsCount || undefined },
            { title: 'Cierre y Libro Mayor', path: '/contabilidad', icon: <Scale size={19} /> },
            { title: 'Fiscal y CFDI', path: '/fiscal', icon: <FileText size={19} /> },
            { title: 'Nómina MX / US', path: '/nomina', icon: <Users size={19} /> },
          ],
        },
        {
          subheader: 'Credenciales y Control',
          items: [
            { title: 'Integraciones, PAC & Webhooks', path: '/administracion', icon: <ShieldCheck size={19} /> },
            { title: 'Conexión API y Tokens', path: '/ajustes', icon: <Settings size={19} /> },
            { title: 'Cambiar de Perfil', path: '/perfiles', icon: <UserCheck size={19} /> },
          ],
        },
      ];
    }

    if (activeProfileId === 'ejecutivo') {
      return [
        {
          subheader: 'Perfil 5 · Ejecutivo / Auditor',
          items: [
            { title: 'Auditoría Forense (Solo Lectura)', path: '/perfil/ejecutivo', icon: <Eye size={19} /> },
            { title: 'Estados Financieros y Mayor', path: '/informes', icon: <FileSpreadsheet size={19} /> },
            { title: 'Cartera del Despacho', path: '/', icon: <LayoutDashboard size={19} /> },
            { title: 'Cobertura del Sistema', path: '/conocimiento/cobertura', icon: <ShieldCheck size={19} /> },
            { title: 'Cambiar de Perfil', path: '/perfiles', icon: <UserCheck size={19} /> },
          ],
        },
      ];
    }

    if (activeProfileId === 'consejo') {
      return [
        {
          subheader: 'Perfil 6 · Consejo Admin.',
          items: [
            { title: 'Board Pack y Hallazgos', path: '/perfil/consejo', icon: <Briefcase size={19} /> },
            { title: 'Estados Financieros', path: '/informes', icon: <FileSpreadsheet size={19} /> },
            { title: 'Cartera de Entidades', path: '/', icon: <LayoutDashboard size={19} /> },
            { title: 'Cambiar de Perfil', path: '/perfiles', icon: <UserCheck size={19} /> },
          ],
        },
      ];
    }

    return [
      {
        subheader: 'Despacho y Perfiles',
        items: [
          { title: 'Cartera del Despacho', path: '/', icon: <LayoutDashboard size={19} /> },
          { title: '6 Perfiles Especializados', path: '/perfiles', icon: <UserCheck size={19} />, badge: 6 },
        ],
      },
      {
        subheader: 'Operación Contable (10 Dominios)',
        items: [
          { title: 'Contabilidad & Cierre', path: '/contabilidad', icon: <Scale size={19} /> },
          { title: 'Bancos y Tesorería', path: '/bancos', icon: <Landmark size={19} /> },
          { title: 'Clientes y Proveedores', path: '/comercial', icon: <Receipt size={19} /> },
          { title: 'Fiscal y CFDI (MX)', path: '/fiscal', icon: <FileText size={19} /> },
          { title: 'Nómina MX / US', path: '/nomina', icon: <Users size={19} /> },
          { title: 'Activos e Inventario', path: '/activos', icon: <Boxes size={19} /> },
          { title: 'Informes Financieros', path: '/informes', icon: <FileSpreadsheet size={19} /> },
          { title: 'Administración y Control', path: '/administracion', icon: <ShieldCheck size={19} /> },
          {
            title: 'Asistencia con IA',
            path: '/asistencia-ia',
            icon: <Bot size={19} />,
            badge: pendingAiCount || undefined,
          },
        ],
      },
      {
        subheader: 'Base de Conocimiento (Obsidian)',
        items: [
          { title: 'Mapa Funcional', path: '/conocimiento/mapa', icon: <Compass size={19} /> },
          {
            title: 'Fichas Funcionales',
            path: '/conocimiento/fichas',
            icon: <FolderKanban size={19} />,
            badge: kbIndex.stats.fichas,
          },
          { title: 'Guías y Referencias', path: '/conocimiento/guias', icon: <BookOpen size={19} /> },
          { title: 'Cobertura del Sistema', path: '/conocimiento/cobertura', icon: <ShieldCheck size={19} /> },
          { title: 'Grafo de Conocimiento', path: '/conocimiento/grafo', icon: <GitBranch size={19} /> },
          { title: 'Validación Pendiente', path: '/conocimiento/validacion', icon: <CheckSquare size={19} /> },
        ],
      },
      {
        subheader: 'Superficies del Repositorio',
        items: [
          {
            title: 'Explorador API REST',
            path: '/herramientas/api',
            icon: <Webhook size={19} />,
            badge: kbIndex.stats.restOps,
          },
          {
            title: 'Constructor CLI',
            path: '/herramientas/cli',
            icon: <Terminal size={19} />,
            badge: kbIndex.stats.cliCommands,
          },
          { title: 'Conexión y Ajustes', path: '/ajustes', icon: <Settings size={19} /> },
        ],
      },
      profileSwitchSection,
    ].slice(0, 4);
  })();

  const isActive = (path: string) => {
    if (path === '/') return location.pathname === '/';
    return location.pathname === path || location.pathname.startsWith(`${path}/`);
  };

  const drawerWidth = isDesktop && collapsed ? MINI_WIDTH : NAV_WIDTH;

  const renderDrawerContent = (mini: boolean) => (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Brand header */}
      <Stack
        direction="row"
        alignItems="center"
        justifyContent={mini ? 'center' : 'space-between'}
        sx={{ px: mini ? 1.5 : 2.5, py: 2.25 }}
      >
        <Stack
          direction="row"
          alignItems="center"
          spacing={1.5}
          sx={{ cursor: 'pointer' }}
          onClick={() => navigate(activeProfile.homeRoute)}
        >
          <Box
            sx={{
              width: 38,
              height: 38,
              borderRadius: '10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'linear-gradient(135deg, #5BE49B 0%, #00A76F 55%, #007867 100%)',
              boxShadow: `0 8px 16px 0 ${alpha('#00A76F', 0.24)}`,
              color: '#fff',
              fontWeight: 800,
              fontSize: '1.08rem',
              flexShrink: 0,
            }}
          >
            M
          </Box>
          {!mini && (
            <Box>
              <Typography variant="subtitle1" sx={{ fontWeight: 800, lineHeight: 1.15, letterSpacing: '-0.01em' }}>
                Mnemosine
              </Typography>
              <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.71rem' }}>
                sedecim-com/Accounting
              </Typography>
            </Box>
          )}
        </Stack>
        {isDesktop && !mini && (
          <IconButton
            size="small"
            onClick={() => setCollapsed(true)}
            aria-label="Contraer menú"
            sx={{
              border: `1px dashed ${alpha(theme.palette.grey[500], 0.28)}`,
              width: 28,
              height: 28,
            }}
          >
            <ChevronLeft size={16} />
          </IconButton>
        )}
      </Stack>

      {isDesktop && mini && (
        <Box sx={{ display: 'flex', justifyContent: 'center', pb: 1 }}>
          <IconButton
            size="small"
            onClick={() => setCollapsed(false)}
            aria-label="Expandir menú"
            sx={{
              border: `1px dashed ${alpha(theme.palette.grey[500], 0.28)}`,
              width: 28,
              height: 28,
            }}
          >
            <ChevronRight size={16} />
          </IconButton>
        </Box>
      )}

      {/* Active Entity badge */}
      {!mini && (
        <Box sx={{ px: 2, pb: 1.75 }}>
          <Box
            sx={{
              p: 1.5,
              borderRadius: '12px',
              bgcolor: alpha(theme.palette.grey[500], 0.08),
            }}
          >
            <Stack direction="row" alignItems="center" spacing={1.25}>
              <Avatar
                sx={{
                  width: 36,
                  height: 36,
                  bgcolor: alpha(theme.palette.primary.main, 0.16),
                  color: 'primary.dark',
                  fontWeight: 800,
                  fontSize: '0.78rem',
                }}
              >
                {activeEntity.jurisdiction}
              </Avatar>
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="subtitle2" noWrap sx={{ fontSize: '0.82rem', fontWeight: 700 }}>
                  {activeEntity.name}
                </Typography>
                <Typography variant="caption" color="text.secondary" noWrap display="block">
                  {activeEntity.gaap} · {activeEntity.currency} · {activeEntity.current_period?.name.split(' ')[0]}
                </Typography>
              </Box>
            </Stack>
            <Select
              size="small"
              fullWidth
              value={activeEntity.entity_id}
              onChange={(e) => setActiveEntityId(e.target.value)}
              sx={{ mt: 1, height: 32, fontSize: '0.76rem', display: { xs: 'flex', md: 'none' } }}
            >
              {entities.map((ent) => (
                <MenuItem key={ent.entity_id} value={ent.entity_id}>
                  {ent.name} ({ent.jurisdiction})
                </MenuItem>
              ))}
            </Select>
          </Box>
        </Box>
      )}

      {/* Navigation sections */}
      <Box sx={{ flex: 1, overflowY: 'auto', px: mini ? 1 : 2, pb: 2 }}>
        {sections.map((section) => (
          <Box key={section.subheader} sx={{ mb: 1.75 }}>
            {!mini && (
              <Typography
                variant="overline"
                sx={{
                  px: 1.25,
                  pt: 0.75,
                  pb: 0.5,
                  display: 'block',
                  color: 'text.disabled',
                  fontSize: '0.6875rem',
                  fontWeight: 700,
                  letterSpacing: '0.07em',
                }}
              >
                {section.subheader}
              </Typography>
            )}
            <List disablePadding>
              {section.items.map((item) => {
                const active = isActive(item.path);
                const btn = (
                  <ListItemButton
                    key={item.path}
                    onClick={() => {
                      navigate(item.path);
                      setMobileOpen(false);
                    }}
                    sx={{
                      borderRadius: '8px',
                      minHeight: 42,
                      mb: 0.35,
                      px: mini ? 1.25 : 1.5,
                      py: 0.75,
                      justifyContent: mini ? 'center' : 'flex-start',
                      color: active
                        ? theme.palette.mode === 'light'
                          ? theme.palette.primary.main
                          : theme.palette.primary.light
                        : 'text.secondary',
                      backgroundColor: active
                        ? alpha(theme.palette.primary.main, theme.palette.mode === 'light' ? 0.08 : 0.16)
                        : 'transparent',
                      '&:hover': {
                        backgroundColor: active
                          ? alpha(theme.palette.primary.main, theme.palette.mode === 'light' ? 0.14 : 0.22)
                          : alpha(theme.palette.grey[500], 0.08),
                      },
                    }}
                  >
                    <ListItemIcon
                      sx={{
                        minWidth: mini ? 0 : 34,
                        color: active
                          ? theme.palette.mode === 'light'
                            ? theme.palette.primary.main
                            : theme.palette.primary.light
                          : 'text.secondary',
                        justifyContent: 'center',
                      }}
                    >
                      {item.icon}
                    </ListItemIcon>
                    {!mini && (
                      <ListItemText
                        primary={item.title}
                        primaryTypographyProps={{
                          fontSize: '0.85rem',
                          fontWeight: active ? 600 : 500,
                          noWrap: true,
                        }}
                      />
                    )}
                    {!mini && item.badge !== undefined && (
                      <Chip
                        label={item.badge}
                        size="small"
                        className="mono-num"
                        sx={{
                          height: 22,
                          borderRadius: '6px',
                          fontSize: '0.7rem',
                          fontWeight: 700,
                          bgcolor: active
                            ? alpha(theme.palette.primary.main, 0.16)
                            : alpha(theme.palette.grey[500], 0.12),
                          color: active
                            ? theme.palette.mode === 'light'
                              ? theme.palette.primary.dark
                              : theme.palette.primary.light
                            : 'text.secondary',
                        }}
                      />
                    )}
                  </ListItemButton>
                );

                return mini ? (
                  <Tooltip key={item.path} title={item.title} placement="right">
                    {btn}
                  </Tooltip>
                ) : (
                  btn
                );
              })}
            </List>
          </Box>
        ))}
      </Box>

      {/* Footer commit badge */}
      {!mini && (
        <Box sx={{ px: 2.5, py: 1.5, borderTop: `1px dashed ${alpha(theme.palette.grey[500], 0.2)}` }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between">
            <Stack direction="row" alignItems="center" spacing={0.75}>
              <Activity size={14} color={theme.palette.primary.main} />
              <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                Vault & Repo
              </Typography>
            </Stack>
            <Chip
              label={kbIndex.commit.slice(0, 7)}
              size="small"
              className="mono-num"
              sx={{
                height: 22,
                borderRadius: '6px',
                fontSize: '0.7rem',
                fontWeight: 700,
                bgcolor: alpha(theme.palette.primary.main, 0.12),
                color: theme.palette.mode === 'light' ? 'primary.dark' : 'primary.light',
              }}
            />
          </Stack>
        </Box>
      )}
    </Box>
  );

  return (
    <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: 'background.default' }}>
      <Box component="nav" sx={{ width: { lg: drawerWidth }, flexShrink: { lg: 0 }, transition: 'width 180ms ease' }}>
        {isDesktop ? (
          <Drawer
            variant="permanent"
            open
            PaperProps={{
              sx: {
                width: drawerWidth,
                transition: 'width 180ms ease',
                borderRight: `1px dashed ${alpha(theme.palette.grey[500], 0.2)}`,
                bgcolor: 'background.default',
                overflowX: 'hidden',
              },
            }}
          >
            {renderDrawerContent(collapsed)}
          </Drawer>
        ) : (
          <Drawer
            variant="temporary"
            open={mobileOpen}
            onClose={() => setMobileOpen(false)}
            ModalProps={{ keepMounted: true }}
            PaperProps={{ sx: { width: NAV_WIDTH, bgcolor: 'background.paper' } }}
          >
            {renderDrawerContent(false)}
          </Drawer>
        )}
      </Box>

      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <AppBar
          position="sticky"
          elevation={0}
          sx={{
            bgcolor: alpha(theme.palette.background.default, 0.8),
            backdropFilter: 'blur(8px)',
            color: 'text.primary',
            borderBottom: `1px dashed ${alpha(theme.palette.grey[500], 0.16)}`,
          }}
        >
          <Toolbar sx={{ minHeight: { xs: 64, lg: 72 }, px: { xs: 2, lg: 4 }, gap: 1.25 }}>
            {!isDesktop && (
              <IconButton onClick={() => setMobileOpen(true)} edge="start" aria-label="Abrir menú">
                <Menu size={21} />
              </IconButton>
            )}

            {/* Global Command Palette trigger */}
            <Box
              onClick={() => setCommandPaletteOpen(true)}
              sx={{
                display: 'flex',
                alignItems: 'center',
                gap: 1.25,
                px: 1.5,
                py: 0.8,
                borderRadius: '10px',
                cursor: 'pointer',
                bgcolor: alpha(theme.palette.grey[500], 0.08),
                border: '1px solid transparent',
                minWidth: { xs: 140, sm: 270, md: 340 },
                transition: 'border-color 150ms ease, background-color 150ms ease',
                '&:hover': {
                  bgcolor: alpha(theme.palette.grey[500], 0.12),
                  borderColor: alpha(theme.palette.grey[500], 0.24),
                },
              }}
            >
              <Search size={16} color={theme.palette.text.secondary} />
              <Typography variant="body2" color="text.secondary" sx={{ flex: 1, fontSize: '0.84rem' }} noWrap>
                Buscar ficha MNE-FUN, guía, API o comando…
              </Typography>
              <Chip
                label="⌘K"
                size="small"
                className="mono-num"
                sx={{
                  height: 22,
                  borderRadius: '6px',
                  fontSize: '0.68rem',
                  fontWeight: 700,
                  bgcolor: 'background.paper',
                  boxShadow: `0 1px 2px ${alpha(theme.palette.grey[500], 0.2)}`,
                  display: { xs: 'none', sm: 'inline-flex' },
                }}
              />
            </Box>

            <Box sx={{ flex: 1 }} />

            {/* Profile Switcher (6 optimized roles + full console) */}
            <Stack direction="row" alignItems="center" spacing={0.75}>
              <UserCheck size={16} color={theme.palette.primary.main} />
              <Select
                size="small"
                value={activeProfileId}
                onChange={(e) => handleProfileChange(e.target.value as UserProfileId)}
                sx={{
                  minWidth: { xs: 145, sm: 205 },
                  height: 36,
                  fontSize: '0.8rem',
                  fontWeight: 700,
                  bgcolor: alpha(theme.palette.primary.main, 0.08),
                }}
              >
                {USER_PROFILES.map((p) => (
                  <MenuItem key={p.id} value={p.id}>
                    {p.numberLabel} · {p.shortName}
                  </MenuItem>
                ))}
              </Select>
            </Stack>

            {/* Entity Selector */}
            <Stack direction="row" alignItems="center" spacing={1} sx={{ display: { xs: 'none', md: 'flex' } }}>
              <Building2 size={16} color={theme.palette.text.secondary} />
              <Select
                size="small"
                value={activeEntity.entity_id}
                onChange={(e) => setActiveEntityId(e.target.value)}
                sx={{
                  minWidth: 230,
                  maxWidth: 280,
                  height: 36,
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  bgcolor: 'background.paper',
                }}
              >
                {entities.map((ent) => (
                  <MenuItem key={ent.entity_id} value={ent.entity_id}>
                    {ent.name} ({ent.jurisdiction})
                  </MenuItem>
                ))}
              </Select>
            </Stack>

            {/* Sync button when in live mode */}
            {apiConfig.mode === 'live' && (
              <Tooltip title="Sincronizar datos desde Mnemosine API (/v1)">
                <IconButton onClick={syncFromLiveApi} disabled={liveSyncing} size="small">
                  <RefreshCw size={18} />
                </IconButton>
              </Tooltip>
            )}

            {/* Mode pill */}
            <Tooltip
              title={
                activeProfile.hasCredentials
                  ? 'Cambiar entre Modo Demo Sandbox y conexión real a Mnemosine API'
                  : 'Credenciales y conexión API reservadas al Perfil 4 (Autorizador Único)'
              }
            >
              <Chip
                onClick={() => activeProfile.hasCredentials && navigate('/ajustes')}
                icon={<Wallet size={14} />}
                label={apiConfig.mode === 'demo' ? 'Modo Demo' : 'API en Vivo'}
                size="small"
                sx={{
                  cursor: activeProfile.hasCredentials ? 'pointer' : 'default',
                  borderRadius: '8px',
                  fontWeight: 700,
                  bgcolor:
                    apiConfig.mode === 'demo'
                      ? alpha(theme.palette.warning.main, 0.16)
                      : alpha(theme.palette.success.main, 0.16),
                  color: apiConfig.mode === 'demo' ? 'warning.dark' : 'success.dark',
                  '& .MuiChip-icon': { color: 'inherit' },
                }}
              />
            </Tooltip>

            {/* AI inbox shortcut */}
            <Tooltip
              title={
                activeProfile.canApprove
                  ? 'Centro de autorización 4 ojos y bandeja IA'
                  : 'Bandeja de revisión IA (Puerta de 4 ojos)'
              }
            >
              <IconButton onClick={() => navigate(activeProfileId === 'autorizador' ? '/perfil/autorizador' : '/asistencia-ia')}>
                <Badge badgeContent={activeProfileId === 'autorizador' ? pendingApprovalsTotal : pendingAiCount} color="error">
                  <Bot size={19} />
                </Badge>
              </IconButton>
            </Tooltip>

            {/* Theme toggle */}
            <Tooltip title={mode === 'light' ? 'Cambiar a modo oscuro' : 'Cambiar a modo claro'}>
              <IconButton onClick={toggleMode}>
                {mode === 'light' ? <Moon size={19} /> : <Sun size={19} />}
              </IconButton>
            </Tooltip>
          </Toolbar>
        </AppBar>

        <Box
          component="main"
          sx={{
            flex: 1,
            width: '100%',
            maxWidth: 1480,
            mx: 'auto',
            px: { xs: 2, sm: 3, lg: 5 },
            py: { xs: 2.5, lg: 3.5 },
          }}
        >
          {apiConfig.mode === 'live' && (
            <Alert severity="info" variant="outlined" sx={{ mb: 2 }}>
              Avance de sólo consulta: con datos reales, nada de lo que captures aquí se guarda ni se contabiliza. Hazlo en
              la terminal con <code>mnemosine</code>. Una raya (—) es un dato que la consola no leyó, no un cero.
            </Alert>
          )}
          <ListsNotRead />
          {children}
        </Box>
      </Box>

      <CommandPalette />
    </Box>
  );
};
