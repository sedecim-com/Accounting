# Despliegue Full-Stack en Firebase Hosting + Cloud Run

Este repositorio incluye la consola web de **Mnemosine** en `frontend/` junto con la configuración de despliegue completo para **Firebase Hosting + Cloud Run**.

## Arquitectura

- **Frontend (`frontend/`):** SPA en React + TypeScript + Vite (genera el paquete de producción en la carpeta de salida `dist` al compilar; incluye los 10 dominios operativos, los 6 perfiles de usuario con segregación de funciones, filtros temporales, visualizador/exportador PDF de CFDI 4.0, réplica de la base de conocimiento Obsidian, Explorador API y Constructor CLI).
- **Backend (`docker/Dockerfile`):** API Express 5 + `libxml2-utils` (`xmllint` para SAT Anexo 24) desplegada en **Cloud Run** (`mnemosine-api`, región `us-central1`, puerto `3000`).
- **Enrutamiento mismo origen (`firebase.json`):** Firebase Hosting reescribe `/v1/**`, `/public/v1/**`, `/health`, `/live` y `/ready` al servicio `mnemosine-api` en Cloud Run, y redirige cualquier otra ruta a `/index.html` (SPA fallback).

## 1. Crear el proyecto Firebase y habilitar servicios

```bash
# 1. Iniciar sesión en Firebase CLI
npx -y firebase-tools@latest login

# 2. Crear el proyecto Firebase (reemplaza el ID si ya está en uso)
npx -y firebase-tools@latest projects:create mnemosine-accounting --display-name "Mnemosine Accounting"

# 3. Vincular este repositorio al proyecto creado
npx -y firebase-tools@latest use mnemosine-accounting
```

> **Plan Blaze requerido para Cloud Run:** Para desplegar el backend en Cloud Run y conectarlo a PostgreSQL 15 / Redis, habilita el plan **Blaze** en [console.firebase.google.com](https://console.firebase.google.com). Si deseas publicar primero solo el frontend (Modo Demo + conexión a una API externa), el plan **Spark** gratuito es suficiente usando `firebase.hosting-only.json`.

## 2. Desplegar el backend en Cloud Run (Full-Stack)

1. Habilita APIs en Google Cloud: `run.googleapis.com`, `artifactregistry.googleapis.com`, `cloudbuild.googleapis.com`.
2. Crea el repositorio de imágenes en Artifact Registry:
   ```bash
   gcloud artifacts repositories create mnemosine \
     --repository-format=docker --location=us-central1 --project=mnemosine-accounting
   ```
3. Aprovisiona **PostgreSQL 15** (con locale ICU, p. ej. Cloud SQL o Neon/Supabase; ejecuta `npm run migrate` con `MIGRATION_DATABASE_URL`) y **Redis** (Memorystore o Upstash).
4. Construye y despliega `mnemosine-api`:
   ```bash
   gcloud builds submit --tag us-central1-docker.pkg.dev/mnemosine-accounting/mnemosine/mnemosine-api:latest -f docker/Dockerfile .

   gcloud run deploy mnemosine-api \
     --project mnemosine-accounting \
     --region us-central1 \
     --image us-central1-docker.pkg.dev/mnemosine-accounting/mnemosine/mnemosine-api:latest \
     --port 3000 \
     --allow-unauthenticated \
     --set-env-vars "NODE_ENV=production,TRUST_PROXY=2,ALLOWED_ORIGINS=https://mnemosine-accounting.web.app" \
     --set-env-vars "DATABASE_URL=<POSTGRES_APP_URL>,REDIS_URL=<REDIS_URL>,JWT_SECRET=<SECRET_64_CHARS>,ENCRYPTION_KEY=<HEX_64_CHARS>"
   ```

## 3. Desplegar el frontend en Firebase Hosting

```bash
cd frontend && npm ci && npm run build && cd ..

# Full-stack (cuando mnemosine-api ya está activo en Cloud Run):
npx -y firebase-tools@latest deploy --only hosting

# Solo frontend (antes de activar Cloud Run / plan Blaze):
npx -y firebase-tools@latest deploy --only hosting --config firebase.hosting-only.json
```

## 4. Despliegue automático con GitHub Actions

El workflow `.github/workflows/deploy-firebase.yml` compila `frontend/`, despliega `mnemosine-api` en Cloud Run y publica Firebase Hosting al hacer push a `develop` o mediante ejecución manual (`workflow_dispatch`).

Configura estos **Repository Secrets** en GitHub (`Settings → Secrets and variables → Actions`):

| Secreto | Uso |
| --- | --- |
| `FIREBASE_PROJECT_ID` | ID del proyecto Firebase (ej. `mnemosine-accounting`) |
| `FIREBASE_SERVICE_ACCOUNT` | JSON de cuenta de servicio con rol `Firebase Hosting Admin` |
| `GCP_SA_KEY` | JSON de cuenta de servicio con roles `Cloud Run Admin`, `Artifact Registry Writer`, `Service Account User` |
| `DATABASE_URL` | URL PostgreSQL 15 del rol de aplicación (sujeto a RLS) |
| `REDIS_URL` | URL de Redis |
| `JWT_SECRET` | Secreto JWT de producción |
| `ENCRYPTION_KEY` | Clave hexadecimal de 64 caracteres para bóveda de certificados |
