FROM nginx:1.30.7-alpine-slim@sha256:8c950211a641ec5b23f265450517001f6bcca533666120ebe36cb4cff3d00a55

RUN apk add --no-cache pcre2=10.49-r0 \
    && apk info --exists pcre2=10.49-r0 \
    && nginx -t
