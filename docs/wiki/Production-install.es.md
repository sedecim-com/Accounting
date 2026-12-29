# Instalar una versión en producción

> Gemela en español de [[Production-install]] · source_sha: 10f0cd12b92049932e4723f880508430e5e184e1

Esta página instala una versión etiquetada de mnemosine en el equipo de un despacho, con `NODE_ENV=production`. Síguela de arriba abajo en **una sola terminal**: los pasos de adelante usan las variables que fijan los de atrás. Para un checkout de desarrollo, usa [[Puesta-en-marcha]].

Se siguió comando por comando en Ubuntu 24.04 con Node 22 y PostgreSQL 16. Las pruebas del proyecto corren sobre PostgreSQL 15. No se ha seguido en otro sistema, donde cambian al menos los dos primeros comandos del paso 3.

**No cubre** actualizar una instalación, que es [[Production-upgrade.es]], la API REST como servicio, Docker, ni el despliegue en la plataforma ([#372](https://github.com/sedecim-com/Accounting/issues/372)).

## Antes de empezar: lo que sólo tú puedes decidir

- **El equipo y la cuenta.** Una cuenta normal del sistema que será dueña de la instalación, no `root`, y que pueda usar `sudo` en los pasos que lo piden.
- **Un disco cifrado.** `.env` guarda las llaves y la base guarda los libros de tus clientes. Enciende antes el cifrado de disco del sistema; mnemosine no lo hace por ti.
- **Adónde van las copias.** Los respaldos, a otro equipo u otro disco; las llaves, las de `.env` y la de los respaldos del paso 8, a un tercer lugar, nunca junto a los respaldos.
- **El proveedor del modelo**, que ve los documentos que le das al agente. Esta página escribe `ollama`, que corre en tu equipo y no pide llave. El paso 7 dice cómo elegir otro.
- **La e.firma.** En producción va en una bóveda: una carpeta cifrada en este equipo, o AWS Secrets Manager. Ve [La bóveda](#la-bóveda).

El programa habla español. Para inglés, agrega `MNEMOSINE_LOCALE=en-US` a `.env` después del paso 5.

## 1. Los programas

Necesitas Node 22.12 o posterior, npm, git, `openssl`, `cron`, y PostgreSQL 15 o posterior en este mismo equipo, con `psql` y `pg_dump` de la misma versión mayor que el servidor.

```bash
node --version
pg_dump --version
sudo -u postgres psql -c 'SHOW server_version'
```

## 2. La versión

Escribe aquí tus propios valores. `TAG` es la versión que vas a instalar: la lista está en [los tags del repositorio](https://github.com/sedecim-com/Accounting/tags), con la forma `v1.0.0`. **Mientras esa lista esté vacía, no hay una versión liberada que instalar.**

```bash
TAG=v1.0.0
FIRM='Despacho Alameda'
ENTITY='Comercial Alameda SA de CV'
RFC=GAL150623QK8
EMAIL=ana@example.com
```

`FIRM` es tu despacho, `ENTITY` y `RFC` son la primera empresa cuyos libros vas a llevar, y `EMAIL` es la primera persona que usará el sistema.

```bash
git clone https://github.com/sedecim-com/Accounting.git ~/mnemosine
cd ~/mnemosine
git switch --detach "$TAG"
npm ci --include=dev
npm run build
node dist/cli/mnemosine.js --version
```

`--include=dev` hace falta: el compilador y el corredor de migraciones son dependencias de desarrollo, y npm las omite cuando `NODE_ENV=production` está puesta en tu shell. La última línea imprime la versión que instalaste, sin la `v`.

**De aquí en adelante, quédate en `~/mnemosine`.** Ahí lee el programa su `.env`; desde otra carpeta `init` no lo ve y empieza uno nuevo en `~/.mnemosine`.

## 3. La base de datos

Ordena el texto como `en_US.UTF-8`, el orden que usan las pruebas del proyecto. El orden queda fijo al crear la base, así que revísalo ahora. PostgreSQL sólo ve un locale nuevo después de reiniciarse, y **el reinicio corta a cualquier otro que use ese servidor**.

```bash
sudo locale-gen en_US.UTF-8
sudo service postgresql restart
sudo -u postgres psql -c "CREATE DATABASE mnemosine TEMPLATE template0 ENCODING 'UTF8' LOCALE 'en_US.UTF-8'"
sudo -u postgres psql -d mnemosine -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION "uuid-ossp"' -c 'CREATE EXTENSION "pgcrypto"' -c 'CREATE EXTENSION "pg_trgm"'
```

Las tres extensiones entran ahora, como administrador: el rol que corre las migraciones no puede crearlas.

## 4. Los roles

Antes de migrar. `mnemosine_app` es el programa, sujeto al aislamiento entre despachos; `mnemosine_owner` es dueño de las tablas y sólo migra. Las contraseñas se generan aquí y llegan a `psql` por una tubería, así que nunca aparecen en la lista de procesos.

Si este servidor ya tiene una instalación de mnemosine, detente: el guion vuelve a fijar las dos contraseñas y la otra instalación pierde su conexión.

```bash
APP_PW=$(openssl rand -hex 24)
OWNER_PW=$(openssl rand -hex 24)
BACKUP_PW=$(openssl rand -hex 24)
{ printf '\\set app_pw %s\n\\set owner_pw %s\n' "$APP_PW" "$OWNER_PW"; cat scripts/provision-roles.sql; } | sudo -u postgres psql -X -d mnemosine
printf "CREATE ROLE mnemosine_backup LOGIN CREATEDB BYPASSRLS PASSWORD '%s';\nGRANT pg_read_all_data TO mnemosine_backup;\n" "$BACKUP_PW" | sudo -u postgres psql -X -d mnemosine -v ON_ERROR_STOP=1
```

La tabla que imprime el primer guion debe decir `f` en `es_superusuario` y en `ignora_rls` para `mnemosine_app` y `mnemosine_owner`.

`mnemosine_backup` es un tercer rol, sólo para los respaldos del paso 8. Un respaldo tiene que leer las filas de todos los despachos, cosa que los otros dos roles no pueden, y puede crear bases para ensayar una restauración en una que después borra.

## 5. La configuración

El programa se niega a arrancar en producción con las llaves publicadas en el repositorio, así que las tuyas existen antes de la primera escritura.

```bash
( umask 077; cat > .env <<EOF
NODE_ENV=production
DATABASE_URL=postgresql://mnemosine_app:$APP_PW@localhost:5432/mnemosine
MIGRATION_DATABASE_URL=postgresql://mnemosine_owner:$OWNER_PW@localhost:5432/mnemosine
BACKUP_DATABASE_URL=postgresql://mnemosine_backup:$BACKUP_PW@localhost:5432/mnemosine
JWT_SECRET=$(openssl rand -base64 48)
ENCRYPTION_KEY=$(openssl rand -hex 32)
MNEMOSINE_PROVIDER=ollama
EOF
)
```

**Copia `.env` ahora al lugar seguro que elegiste, nunca junto a los respaldos.** Sin `ENCRYPTION_KEY`, las cuentas bancarias que se guardaron con ella no se pueden volver a leer, ni siquiera desde un respaldo, y cambiarla después tiene el mismo efecto.

No partas de `.env.example`: está escrito para desarrollo, y su `VAULT_BACKEND=local-dev` se rechaza en producción. Es la referencia de lo que significa cada variable.

### Quién puede entrar a la API

La API es opcional: los comandos de esta página no la usan. Si la corres con un proveedor de identidad (las variables `AUTH_OIDC_*`), dos ajustes deciden quién entra:

- `AUTH_LOCAL_TOKENS=false` hace que rechace los tokens firmados con `JWT_SECRET`, así que sólo se aceptan los del proveedor. Ponlo, salvo que un script tuyo firme los suyos. Esos tokens necesitan `iat` y `exp`, no pueden tener más edad que `JWT_ACCESS_EXPIRATION` (una hora si la dejas fuera) y deben nombrar a un usuario activo, y sólo llegan a las empresas que ese usuario tiene concedidas (paso 6).
- `AUTH_OIDC_TRUSTED_EMAIL_ISSUER` es para un proveedor que no dice si un correo está verificado, como Microsoft Entra ID por omisión. Sin él, un primer inicio de sesión no se vincula a un usuario que ya existe con ese correo, y la respuesta lo dice. Mira [[Seguridad-y-credenciales]].

`JWT_SECRET` necesita al menos 32 caracteres, o el programa se niega a arrancar en producción. El de arriba tiene 64.

### La bóveda

Sáltate esto si el despacho no va a guardar una e.firma, un CSD o una llave de Contalink. Sin bóveda los libros funcionan, y todo comando que necesita una de ésas se detiene con un error que nombra `VAULT_BACKEND`. Puedes volver después.

La bóveda en este equipo es una carpeta de archivos cifrados, que abre una llave guardada en otra carpeta:

```bash
install -d -m 700 ~/mnemosine-keys
node dist/cli/mnemosine.js vault key create --output ~/mnemosine-keys/vault.key
printf '\nVAULT_BACKEND=local-file\nVAULT_DIR=%s\nVAULT_KEY_FILE=%s\n' "$HOME/mnemosine-vault" "$HOME/mnemosine-keys/vault.key" >> .env
```

**Haz ahora dos copias de `~/mnemosine-keys/vault.key`**, fuera de este equipo y aparte de los respaldos. Si la pierdes, nadie puede volver a abrir la bóveda y hay que cargar otra vez cada e.firma; los libros no se afectan. Quien tenga la llave y la carpeta puede usar las e.firmas de tus clientes. Copia también `.env` otra vez: tiene tres líneas nuevas.

Un respaldo del paso 8 no incluye la bóveda: copia `~/mnemosine-vault` con cada uno. `docs/RUNBOOK.md` («La bóveda local») dice cómo restaurarla y cómo cambiar su llave.

La otra bóveda es `VAULT_BACKEND=aws-secrets-manager`, que necesita una cuenta de AWS y `AWS_REGION`.

## 6. Las tablas, el despacho y la primera empresa

```bash
npm run migrate
node dist/cli/mnemosine.js tenant create "$FIRM" --yes
TENANT=$(node dist/cli/mnemosine.js tenant list --quiet)
node dist/cli/mnemosine.js init --yes --tenant "$TENANT" --entity "$ENTITY" --rfc "$RFC" --country MX --currency MXN
```

`npm run migrate` termina con `All migrations complete.` y `Applying isolation policies...`. El despacho se crea antes de `init` para que tenga su propio nombre: sin él, `init` crea los dos y el despacho toma el nombre de la empresa.

`init` crea la empresa con su catálogo de cuentas y su ejercicio fiscal, y escribe `MNEMOSINE_TENANT` en `.env`. Termina con las mismas comprobaciones del paso 7.

Después, el primer usuario. El comando pide la contraseña sin mostrarla. `owner` lo puede todo, así que dáselo a una sola persona.

```bash
node dist/cli/mnemosine.js user create --email "$EMAIL" --role owner --yes
```

Un usuario nuevo todavía no llega a ninguna empresa, tampoco el dueño. Esto le da al primero todas las del despacho, y queda en la bitácora con el motivo que escribas en `--reason`, en tus palabras. Si ya pusiste las variables `AUTH_OIDC_*`, corre antes `node dist/cli/mnemosine.js login`: el comando pregunta quién eres.

```bash
node dist/cli/mnemosine.js user access add "$EMAIL" --all-entities --reason "first user of the firm" --user "$EMAIL"
```

`--all-entities` es para quien lleva todo el despacho. A cada persona que crees después dale sólo las empresas en las que trabaja, por nombre, RFC o id, con tu propio correo en `--user`:

```bash
node dist/cli/mnemosine.js user access add ana@example.com "Client A" "Client B" --reason "keeps their books" --user "$EMAIL"
```

Una empresa que crees después no la tiene nadie hasta que la des de la misma forma, tampoco tú.

## 7. Comprobarlo

```bash
node dist/cli/mnemosine.js doctor
```

Debe terminar con `Opera con avisos.` y sin ninguna ✘. En una instalación nueva se esperan cuatro avisos: capacidad huérfana, coherencia del CLI, rol de auditor, y segregación de funciones, porque una sola persona tiene todavía todos los permisos. Toda ✘ trae su remedio debajo.

`doctor` no llama al modelo. `node dist/cli/mnemosine.js status` sí, y dice si contesta.

Para usar un proveedor distinto de `ollama`, borra de `.env` la línea `MNEMOSINE_PROVIDER` y corre `node dist/cli/mnemosine.js init --section ai`, que pide la llave sin mostrarla. Las opciones están en [[Proveedores-de-modelo]].

## 8. El primer respaldo

**Si pierdes la llave de los respaldos, pierdes los respaldos.** Cada respaldo es un archivo que sólo abre esta llave, no hay otra entrada, y nadie puede volver a hacer la llave. Por eso la llave va primero, con sus copias:

```bash
install -d -m 700 ~/mnemosine-keys
node dist/cli/mnemosine.js vault key create --output ~/mnemosine-keys/backup.key
printf '\nBACKUP_KEY_FILE=%s\n' "$HOME/mnemosine-keys/backup.key" >> .env
```

**Haz ahora dos copias de `~/mnemosine-keys/backup.key`**, fuera de este equipo y aparte de los respaldos: quien tenga un respaldo y su llave lee los libros de todos tus clientes. La llave tiene una carpeta propia porque `backup create` rechaza la que está en la carpeta de los respaldos, o en una que la contiene, como tu carpeta personal. Copia otra vez también `.env`: tiene una línea nueva.

```bash
install -d -m 700 ~/respaldos
node dist/cli/mnemosine.js backup create --target ~/respaldos
node dist/cli/mnemosine.js backup verify --restore ~/respaldos/*.dump
```

El último comando restaura el respaldo en una base de usar y tirar y revisa ahí el mayor. El archivo trae los datos de todos tus clientes y **no** trae ninguna llave: para recuperarte necesitas el respaldo, su llave y las llaves de `.env`.

## 9. Lo que corre solo

Nada queda programado hasta que lo hagas. Corre esto una sola vez: agrega dos líneas al `cron` de tu cuenta, un respaldo cada noche a las 02:30 y, cada 15 minutos, los trabajos que crees después con `node dist/cli/mnemosine.js jobs create`.

```bash
{ crontab -l 2>/dev/null; cat <<EOF
30 2 * * * cd $HOME/mnemosine && $(command -v node) dist/cli/mnemosine.js backup create --target $HOME/respaldos >> $HOME/mnemosine-cron.log 2>&1
*/15 * * * * cd $HOME/mnemosine && $(command -v node) dist/cli/mnemosine.js jobs run-due --yes >> $HOME/mnemosine-cron.log 2>&1
EOF
} | crontab -
crontab -l
```

Tres cosas quedan de tu lado:

- **Copia `~/respaldos` fuera de este equipo**, sin la llave, y decide cuánto tiempo lo conservas. Nada borra los respaldos viejos. Conserva la llave de los respaldos mientras conserves el último que se hizo con ella.
- **Ensaya una restauración cada cierto tiempo**, con `node dist/cli/mnemosine.js backup verify --restore` sobre el archivo más reciente.
- **Decide si los trabajos leen sistemas externos.** No lo hacen, salvo que agregues `--live` a la segunda línea. Los trabajos corren con tu credencial del proveedor: ve «Trabajos programados» en [`docs/RUNBOOK.md`](https://github.com/sedecim-com/Accounting/blob/main/docs/RUNBOOK.md).

## Lo que sigue

[[Manual-Primer-cliente]] continúa desde aquí: el régimen fiscal de la empresa, su catálogo de cuentas y sus saldos iniciales. Los manuales escriben `npm run mnemosine --`; en esta instalación teclea `node dist/cli/mnemosine.js`, que es el programa que construiste.
