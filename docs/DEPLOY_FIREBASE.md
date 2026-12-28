# Despliegue Full-Stack en Firebase Hosting + Cloud Run

Este repositorio incluye la consola web de **Mnemosyne** en `frontend/` junto con la configuración de despliegue para **Firebase Hosting + Cloud Run** (BFF Gateway `mnemosine-gateway` + API `mnemosine-api`).

## Arquitectura

- **Frontend (`frontend/`):** SPA en React + TypeScript + Vite (genera `frontend/dist`; incluye los 10 dominios operativos, los 6 perfiles de interfaz, filtros temporales, visualizador/exportador PDF de CFDI 4.0, réplica de la base de conocimiento Obsidian, Explorador API y Constructor CLI).
- **BFF Web Gateway (`mnemosine-gateway`):** Ejecuta `node dist/gateway/main.js` desde la misma imagen `docker/Dockerfile`. Mantiene sesiones de navegador con cookie `HttpOnly; Secure; SameSite=Strict`, OIDC PKCE, cabecera CSRF `X-Mnemosyne-Request: 1`, CSP estricta y proxy de solo lectura (`GET`/`HEAD`) hacia `/v1/**` sin exponer tokens Bearer al navegador.
- **Backend API (`mnemosine-api`):** Ejecuta `node dist/index.js` con Express 5 + `libxml2-utils` (`xmllint` para SAT Anexo 24) en **Cloud Run** (puerto `3000`). `/metrics` falla cerrado en producción/Cloud Run (`404`) salvo configuración explícita de `METRICS_AUTH_TOKEN` o `METRICS_PUBLIC=true` detrás de un balanceador privado.
- **Enrutamiento mismo origen (`firebase.json`):** Firebase Hosting aplica cabeceras de seguridad (CSP, HSTS, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`), reescribe `/auth/**`, `/healthz` y `/v1/**` a `mnemosine-gateway`, `/public/v1/**`, `/health`, `/live` y `/ready` a `mnemosine-api`, y redirige cualquier otra ruta a `/index.html`.

## 1. Crear el proyecto Firebase y habilitar servicios

```bash
# 1. Iniciar sesión en Firebase CLI
npx -y firebase-tools@latest login

# 2. Crear el proyecto Firebase (reemplaza el ID si ya está en uso)
npx -y firebase-tools@latest projects:create mnemosine-accounting --display-name "Mnemosyne Accounting"

# 3. Vincular este repositorio al proyecto creado
npx -y firebase-tools@latest use mnemosine-accounting
```

> **Plan Blaze requerido para Cloud Run:** Para desplegar el backend y el gateway en Cloud Run y conectarlos a PostgreSQL 15 / Redis, habilita el plan **Blaze** en [console.firebase.google.com](https://console.firebase.google.com). Si deseas publicar únicamente el frontend estático (Modo Demo), el plan **Spark** gratuito es suficiente pasando `--config firebase.hosting-only.json` (sin sobrescribir `firebase.json`).

## 2. Construir imagen y desplegar Cloud Run con Secret Manager

1. Habilita APIs en Google Cloud: `run.googleapis.com`, `artifactregistry.googleapis.com`, `secretmanager.googleapis.com`.
2. Crea el repositorio de imágenes en Artifact Registry:
   ```bash
   gcloud artifacts repositories create mnemosine \
     --repository-format=docker --location=us-central1 --project=mnemosine-accounting
   ```
3. Aprovisiona **PostgreSQL 15** (con locale ICU; ejecuta `npm run migrate` con `MIGRATION_DATABASE_URL`), **Redis** y almacena los secretos en **GCP Secret Manager** (`mnemosine-database-url`, `mnemosine-redis-url`, `mnemosine-jwt-secret`, `mnemosine-encryption-key`).
4. Construye y sube la imagen (`gcloud builds submit` no acepta `-f`, por lo que se construye con Docker + Artifact Registry):
   ```bash
   gcloud auth configure-docker us-central1-docker.pkg.dev --quiet

   IMAGE="us-central1-docker.pkg.dev/mnemosine-accounting/mnemosine/mnemosine-api:latest"
   docker build -f docker/Dockerfile -t "$IMAGE" .
   docker push "$IMAGE"

   gcloud run deploy mnemosine-api \
     --project mnemosine-accounting \
     --region us-central1 \
     --image "$IMAGE" \
     --platform managed \
     --port 3000 \
     --allow-unauthenticated \
     --set-env-vars "^@^NODE_ENV=production@TRUST_PROXY=2@ALLOWED_ORIGINS=https://mnemosine-accounting.web.app,https://mnemosine-accounting.firebaseapp.com@METRICS_ENABLED=false" \
     --set-secrets "DATABASE_URL=mnemosine-database-url:latest,REDIS_URL=mnemosine-redis-url:latest,JWT_SECRET=mnemosine-jwt-secret:latest,ENCRYPTION_KEY=mnemosine-encryption-key:latest"
   ```
5. Para habilitar sesiones web con cookie `HttpOnly`, despliega también el servicio BFF `mnemosine-gateway` usando la misma imagen con `--command=node,--args=dist/gateway/main.js` y sus variables OIDC/session de `src/gateway/config.ts`.

## 3. Desplegar el frontend en Firebase Hosting

```bash
cd frontend && npm ci && npm run typecheck && npm run lint && npm test && npm run build && cd ..

# Selecciona el archivo de configuración de forma no destructiva:
CONFIG_FILE="$(bash scripts/select-firebase-config.sh --hosting-only false)"
npx -y firebase-tools@latest deploy --only hosting --config "$CONFIG_FILE"

# Solo frontend estático (sin Cloud Run / plan Spark, sin tocar firebase.json):
CONFIG_FILE="$(bash scripts/select-firebase-config.sh --hosting-only true)"
npx -y firebase-tools@latest deploy --only hosting --config "$CONFIG_FILE"
```

## 4. Despliegue automático con GitHub Actions

El workflow `.github/workflows/deploy-firebase.yml` valida y compila `frontend/`, despliega `mnemosine-api` en Cloud Run (montando secretos desde GCP Secret Manager) y publica Firebase Hosting en el entorno protegido `production` seleccionando la configuración con `scripts/select-firebase-config.sh` (separando `deploy_backend` de `hosting_only` para nunca sobrescribir `firebase.json`).

Configura estos **Repository / Environment Secrets** en GitHub (`Settings → Environments → production`):

| Secreto | Uso |
| --- | --- |
| `FIREBASE_PROJECT_ID` | ID del proyecto Firebase (ej. `mnemosine-accounting`) |
| `FIREBASE_SERVICE_ACCOUNT` | JSON de cuenta de servicio con rol `Firebase Hosting Admin` |
| `GCP_SA_KEY` | JSON de cuenta de servicio con roles `Cloud Run Admin`, `Artifact Registry Writer`, `Service Account User` y acceso a Secret Manager |
