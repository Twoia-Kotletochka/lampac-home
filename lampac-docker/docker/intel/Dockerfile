ARG LAMPAC_BASE_IMAGE=ghcr.io/lampac-nextgen/lampac@sha256:c15422033c629513a8f01238762c51fb48e9ccb873e9b77a6b3062e6ce681f03
FROM ${LAMPAC_BASE_IMAGE}

USER root
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends intel-media-va-driver-non-free=25.2.3+ds1-1 vainfo \
    && rm -rf /var/lib/apt/lists/*

ENV LIBVA_DRIVER_NAME=iHD
USER lampac
