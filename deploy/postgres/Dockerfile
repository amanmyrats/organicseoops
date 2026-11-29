FROM postgres:18.6-alpine3.24@sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873

# The official entrypoint supports nonroot initialization; no gosu is needed.
# Only new Alpine volumes or verified logical restores are supported (D056).
# Alpine fixes newer than the pinned base image (minimums, so the build fails if a fix is missing).
RUN apk add --no-cache --upgrade 'brotli-libs>=1.2.1-r0' 'krb5-libs>=1.22.3-r0' 'libcurl>=8.23.0-r0' \
        'libxml2>=2.13.9-r5' 'libxslt>=1.1.43-r4' 'musl>=1.2.6-r3' 'musl-utils>=1.2.6-r3' 'zlib>=1.3.2-r1' \
    && rm /usr/local/bin/gosu
USER 70:70
