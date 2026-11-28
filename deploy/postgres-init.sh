#!/bin/sh
set -eu

APP_PASSWORD="$SAPIENS_APP_DB_PASSWORD"
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 --set=app_password="$APP_PASSWORD" <<'SQL'
CREATE ROLE sapiens_app LOGIN PASSWORD :'app_password';
CREATE DATABASE sapiens OWNER sapiens_app;
\connect sapiens
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
SQL
unset APP_PASSWORD
