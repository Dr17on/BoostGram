# BoostGram

## Subir a GitHub
1. En github.com crea un repositorio **privado** llamado `boostgram`.
2. Pulsa "uploading an existing file", arrastra todos los archivos (descomprimidos) y confirma.

## Desplegar en Botkeep
1. Crea el bot en @BotFather y copia el token.
2. En Botkeep importa el repositorio, comando de inicio `npm start`, Node 20 o superior.
3. Añade los secretos: `BOT_TOKEN`, `ADMIN_IDS` (tu ID numérico), `TEST_CHANNEL_ID` (opcional), `TZ_BOT`.
4. Escribe /start y luego /panel al bot.

## Primera prueba
Crea un canal de pruebas, añade el bot como administrador y pon su ID en `TEST_CHANNEL_ID`.
Registra otro canal, apruébalo, activa /prueba y usa /publicar 1.

## Importante
La base de datos está en `data/`. Comprueba que tu servidor la conserva al redesplegar; usa /respaldo antes.

## Pendiente
Directorio web y miniapp, anuncios, clones, créditos/premium, reportes, sorteos.
