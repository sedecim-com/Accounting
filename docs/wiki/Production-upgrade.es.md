# Actualizar una instalación a una versión nueva

> Gemela en español de [[Production-upgrade]] · source_sha: 566d1c9dd1cdf1f1897e185062f7a2a0928b022b

Esta página lleva una instalación hecha con [[Production-install.es]] de su tag al siguiente, en el mismo equipo y con libros de verdad adentro. También sirve para una instalación hecha desde el repositorio antes de que hubiera tags. Síguela de arriba abajo en **una sola terminal**, con la cuenta que es dueña de la instalación: los pasos de adelante usan las variables que fijan los de atrás.

**El respaldo no es opcional.** Desde la migración 041 el mayor no se puede editar, así que un error de datos no se repara a mano, y [no hay camino de regreso hacia abajo](#no-hay-camino-de-regreso-hacia-abajo). Un respaldo hecho antes de actualizar es la única forma de volver.

**Lo que no promete:**

- **Actualizar sin pausa.** Nadie puede usar mnemosine desde el paso 3 hasta el final del paso 6, y cuánto dura depende de tus datos.
- **Saltar versiones.** Ve de un tag en un tag. Si hay otros entre el tuyo y el que quieres, sigue la página completa una vez por cada uno.

Nada de esto cambia una llave que ya tienes, y el paso 4 agrega una a `.env` si te falta: la de los respaldos. Una `ENCRYPTION_KEY` nueva dejaría ilegibles las cuentas bancarias que se guardaron con la anterior.

No había una versión liberada con la que probar esto. Se siguió comando por comando en Ubuntu 24.04 con Node 22 y PostgreSQL 16, entre dos commits recientes de la rama de desarrollo con tags de usar y tirar, sobre unos libros pequeños. También se siguió el regreso, con una migración escrita para fallar.

## 1. Qué versión

Las versiones que hay, en orden, y después la que tienes:

```bash
cd ~/mnemosine
git fetch --tags
git tag --list 'v*' --sort=version:refname
OLD_TAG=$(git describe --tags --exact-match 2>/dev/null || git rev-parse HEAD)
echo "$OLD_TAG"
```

**Anota la última línea**: es la versión a la que vuelves si algo falla. Después pon en `TAG` la que sigue de ella en la lista. Si no hay ninguna, no hay nada que actualizar.

**Si no es una versión sino 40 letras y números**, tu copia salió del repositorio sin versión, y ése es su nombre exacto. Anótalo igual: sirve en todos los `$OLD_TAG` de esta página, también para [volver](#volver). Si instalaste antes de que hubiera versiones, tu `TAG` es la primera de la lista, y las notas de esa versión dicen qué más hacer.

```bash
TAG=v1.1.0
```

## 2. Comprobar que un respaldo se restaura

Durante este paso todavía se puede trabajar.

```bash
node dist/cli/mnemosine.js backup create --target ~/respaldos
BACKUP=$(ls -t ~/respaldos/*.dump | head -n 1)
node dist/cli/mnemosine.js backup verify --restore "$BACKUP"
```

El último comando restaura el archivo en una base de usar y tirar y revisa ahí el mayor. Debe decir que restauró, con 0 hallazgos. **Si no lo dice, detente aquí**: todavía no ha cambiado nada, y actualizar sin un respaldo que se restaura es no tener regreso.

## 3. Detener todo, y respaldar otra vez

Pide a todos que terminen y cierren mnemosine. Si usas la API REST, detenla como la arrancaste. Esto guarda tu `cron` y apaga sus líneas de mnemosine, también la del respaldo de cada noche:

```bash
crontab -l > ~/crontab-before-upgrade
sed 's/^\([^#].*mnemosine\.js\)/# \1/' ~/crontab-before-upgrade | crontab -
pgrep -af 'dist/(index|cli/mnemosine)\.js'
sudo -u postgres psql -c "SELECT usename, state, query_start FROM pg_stat_activity WHERE datname = 'mnemosine'"
```

`pgrep` no debe imprimir nada y la consulta debe terminar con `(0 rows)`. Si no, algo sigue corriendo: un trabajo que no ha terminado, la API o la sesión de alguien. Espera a que acabe o ciérralo, y repite las dos últimas líneas.

Ahora, el respaldo al que volverías. Lo que se escribió después del paso 2 sólo está en éste.

```bash
node dist/cli/mnemosine.js backup create --target ~/respaldos
BACKUP=$(ls -t ~/respaldos/*.dump | head -n 1)
node dist/cli/mnemosine.js backup verify --restore "$BACKUP"
echo "$BACKUP"
```

Debe restaurarse con 0 hallazgos, como el primero. Anota el nombre del archivo.

## 4. La versión nueva

```bash
git switch --detach "$TAG"
rm -rf dist
npm ci --include=dev
npm run build
node dist/cli/mnemosine.js --version
git diff "$OLD_TAG" "$TAG" -- .env.example
```

`--version` debe imprimir la versión nueva, sin la `v`. `dist` es el programa construido, y se borra antes porque `npm run build` deja ahí lo que tenía la otra versión. La última línea muestra las variables que esta versión agrega o cambia, o nada si no hay: léelas, y agrega a `.env` sólo lo que necesites.

**La base sigue como estaba.** Si algo falla aquí, vuelve con las cuatro primeras líneas, con `"$OLD_TAG"` en lugar de `"$TAG"`, y después enciende otra vez el `cron` como en el paso 6.

### La llave de los respaldos

**Si pierdes esta llave, pierdes los respaldos hechos con ella.** Cada respaldo es un archivo que sólo abre esta llave, y no hay otra entrada. Sin la llave no se hace ningún respaldo, **tampoco el de cada noche**, así que se crea ahora, antes de que el `cron` vuelva a correr. Si esto imprime una línea con una ruta, ya la tienes: sigue con el paso 5.

```bash
grep '^BACKUP_KEY_FILE=' .env
```

Si no, créala una sola vez:

```bash
install -d -m 700 ~/mnemosine-keys
node dist/cli/mnemosine.js vault key create --output ~/mnemosine-keys/backup.key
printf '\nBACKUP_KEY_FILE=%s\n' "$HOME/mnemosine-keys/backup.key" >> .env
```

**Haz ahora dos copias de `~/mnemosine-keys/backup.key`**, fuera de este equipo y aparte de los respaldos. La llave necesita una carpeta propia: se rechaza la que está en la carpeta de los respaldos, o en una que la contiene, como tu carpeta personal.

## 5. Las tablas

```bash
npm run migrate
```

Aplica sólo las migraciones que tu base todavía no tiene, y termina con `All migrations complete.` y `Applying isolation policies...`. Antes toma un candado, así que dos corridas a la vez nunca se mezclan: la segunda dice que está esperando, y sigue cuando termina la primera.

**Si termina de cualquier otra forma, no arranques el programa**: puede decir `Migration failed:` o `Hardening failed:`, o sólo detenerse con un error, como cuando pierde su conexión. Ve a [Si una migración falla a medias](#si-una-migración-falla-a-medias).

## 6. Comprobarlo, y volver a arrancar

```bash
node dist/cli/mnemosine.js doctor
```

Debe terminar con `Opera con avisos.` y sin ninguna ✘. Toda ✘ trae su remedio debajo.

**Si llevas nómina en México, lee también el renglón «Prima de riesgo de trabajo».** Es un aviso, no una ✘, e importa antes de la siguiente nómina: desde la versión 1.0 una nómina mexicana no se calcula hasta que esté registrada la prima de riesgo de trabajo del registro patronal. El renglón nombra cada entidad a la que le falta y el comando que la carga, `entity risk-premium add`; la cifra está en la determinación anual que la empresa presentó al IMSS, o en la resolución del IMSS.

**Da a cada persona sus empresas.** Nadie tiene ninguna, tampoco el dueño, salvo que se haya escrito directamente en la base; `user list` dice quién sí. Desde la versión 1.0 las concede con un comando alguien con `users:manage`. Sin eso una persona no entra a la API, ni puede decir a qué actos sirve el IVA de una cuenta, declarar las prestaciones propias de un trabajador o aprobar el uso desatendido de la e.firma. Si un guion tuyo firma sus propios tokens con `JWT_SECRET`, dale al usuario que nombra las empresas de su `entities` antes de arrancar la API: hasta entonces la respuesta es 403, igual que para un token sin `entities` o con la lista vacía.

```bash
node dist/cli/mnemosine.js user list
node dist/cli/mnemosine.js user access add ana@example.com --all-entities --reason "partner of the firm" --user owner@example.com
```

La segunda línea es para una persona que lleva todas las empresas del despacho; para cualquier otra escribe sus empresas, por nombre, RFC o id, en lugar de `--all-entities`: `--reason` es tu motivo, en tus palabras; `--user` dice quién concede el acceso, y `--dry-run` lo enseña sin escribirlo.

**Si un programa tuyo repite peticiones a la API con `Idempotency-Key`,** deja que termine las pendientes antes de actualizar. La versión nueva devuelve también las respuestas que grabó la anterior, con una excepción: cuando la sesión tenía el id de su empresa en una grafía poco común (mayúsculas y minúsculas mezcladas, o guiones sólo en algunos grupos) y ni el token ni la cabecera la traen ya, la repetición responde 409. Nada se hace dos veces. No la envíes con otra llave: busca antes el pago, o lo que hiciera la petición, y envíala sólo si no está.

Después, un respaldo con la versión nueva, que además prueba que su llave sirve:

```bash
node dist/cli/mnemosine.js backup create --target ~/respaldos
node dist/cli/mnemosine.js backup verify --restore "$(ls -t ~/respaldos/*.dump | head -n 1)"
```

Debe restaurarse con 0 hallazgos. Si dice que no hay llave de respaldos, vuelve a [La llave de los respaldos](#la-llave-de-los-respaldos): el respaldo de cada noche se detendría en el mismo lugar.

Cuando no haya ninguna ✘ y el respaldo se restaure, enciende otra vez el `cron`, arranca la API si la usas, y avisa a todos que ya pueden volver:

```bash
crontab ~/crontab-before-upgrade
crontab -l
```

Conserva el respaldo del paso 3. Es de `$OLD_TAG`: sus tablas son las que esa versión conoce. Los respaldos que hiciste antes de tener llave se siguen restaurando, con un aviso, si agregas `--allow-unsealed`, y no la necesitan: guárdalos en un lugar seguro, y bórralos cuando ya no los necesites.

## Si una migración falla a medias

**En qué estado queda la base.** Cada archivo de migración es una transacción, junto con la fila que lo registra en `public.migrations`. Por eso:

- **El archivo que falló no dejó nada.** Es el último que tiene una línea `Executing` y no tiene su línea `Completed`. Se deshizo entero y no está registrado.
- **Los archivos anteriores quedan aplicados y registrados.** No se deshacen.
- **Los archivos que seguían no corrieron.**
- **El aislamiento entre despachos se volvió a aplicar** a las tablas que hay, también después de una falla, si la salida llega a `Applying isolation policies...` y no dice después `Hardening failed:`. Si no, como cuando se pierde la conexión, una tabla creada en esta corrida puede no tener aislamiento.
- El candado se soltó.

La base queda entonces entre dos versiones, y ninguno de los dos programas está hecho para ella: el viejo no conoce las tablas nuevas, y el nuevo espera tablas que faltan. **No arranques ninguno de los dos sobre ella.**

**Qué se calla el mensaje.** Nombra el código, la restricción, la tabla y la columna, y no la fila que la rompió, porque una fila puede llevar un RFC, una CURP o un NSS y esta salida suele acabar en un registro. Tampoco pone la sugerencia de la base. Para verlo todo, pídelo en una terminal que nadie más lea, y no guardes la salida:

```bash
npm run migrate -- --show-row
```

Corre otra vez las migraciones, desde el archivo que falló.

**Si la causa vino de fuera** (un disco lleno, una conexión perdida, el equipo que se apagó), repárala y corre `npm run migrate` otra vez. Salta lo que está registrado y empieza en el archivo que falló. Si termina, sigue con el paso 6.

**En cualquier otro caso, vuelve a la versión que tenías**, como se dice abajo. Nunca edites una migración, ni una aplicada ni la que falló, ni las filas de `public.migrations`: tu base dejaría de ser una que alguna versión conozca. Guarda la salida de `npm run migrate` y repórtala en [una issue](https://github.com/sedecim-com/Accounting/issues), sin los datos de tus clientes.

### Volver

En la misma terminal. Si la cerraste, corre antes `cd ~/mnemosine` y vuelve a fijar `OLD_TAG` y `BACKUP` con lo que anotaste. Primero, el programa que tenías:

```bash
git switch --detach "$OLD_TAG"
rm -rf dist
npm ci --include=dev
npm run build
node dist/cli/mnemosine.js --version
```

Después el respaldo, en **otra** base. La que falló no se toca.

```bash
APP_PW=$(sed -n 's#^DATABASE_URL=postgresql://mnemosine_app:\([^@]*\)@.*#\1#p' .env)
OWNER_PW=$(sed -n 's#^MIGRATION_DATABASE_URL=postgresql://mnemosine_owner:\([^@]*\)@.*#\1#p' .env)
node dist/cli/mnemosine.js backup restore "$BACKUP" --target mnemosine_restored --yes
sudo -u postgres psql -X -d mnemosine_restored -v ON_ERROR_STOP=1 -c 'REASSIGN OWNED BY mnemosine_backup TO mnemosine_owner' -c 'ALTER DATABASE mnemosine_restored OWNER TO postgres' -c 'REVOKE ALL ON FUNCTION refresh_reporting_views(TEXT[], BOOLEAN) FROM PUBLIC'
{ printf '\\set app_pw %s\n\\set owner_pw %s\n' "$APP_PW" "$OWNER_PW"; cat scripts/provision-roles.sql; } | sudo -u postgres psql -X -d mnemosine_restored
```

`backup restore` abre el respaldo con la llave con la que se hizo, si tiene una, y crea la base con el orden de texto de la que se respaldó. Deja las tablas sin su dueño y los roles sin sus permisos, y termina con la lista de lo que falta. **Sigue esta página y no esa lista**: las dos últimas líneas hacen su primera parte, con las contraseñas que ya tienes en `.env`, y el bloque siguiente hace el resto sin cambiar `.env`.

**Si alguna línea imprimió un error, detente.** Tus datos siguen en el respaldo y en la base que falló; para intentarlo otra vez, corre antes `sudo -u postgres dropdb mnemosine_restored`. Si no hubo ninguno, cambia las dos bases por nombre, para que `.env` siga siendo válido:

```bash
FAILED=mnemosine_failed_$(date +%Y%m%d_%H%M)
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "ALTER DATABASE mnemosine RENAME TO $FAILED" -c 'ALTER DATABASE mnemosine_restored RENAME TO mnemosine'
npm run migrate
node dist/cli/mnemosine.js doctor
```

Con el programa viejo, `npm run migrate` no tiene nada que aplicar: todos los archivos deben decir `Skipping`. Está ahí por su última línea, que repone las políticas de aislamiento. `doctor` debe terminar como en el paso 6. Después enciende otra vez el `cron`, también como en el paso 6.

Estás donde estabas en el paso 3. La base que falló conserva el nombre que tiene `$FAILED`, y también trae los datos de tus clientes: cuando se entienda la falla, bórrala con `sudo -u postgres dropdb` y ese nombre.

## No hay camino de regreso hacia abajo

Ninguna migración tiene su reversa, y no hay un comando que baje de versión una base. Una reversa tendría que borrar lo que se escribió en las tablas nuevas, o inventar lo que pedían las viejas, sobre un mayor que no se puede editar y una bitácora que sólo crece. Una actualización que terminó y resultó mala se corrige en la versión siguiente, con una migración nueva que va hacia adelante. Volver al respaldo después de que alguien trabajó en la versión nueva pierde todo lo que se capturó desde entonces.
