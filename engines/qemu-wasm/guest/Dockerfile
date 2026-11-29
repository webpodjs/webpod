# Guest image for the QEMU-Wasm engine: Linux kernel (uncompressed ELF vmlinux, booted through
# PVH) and a busybox initramfs (uncompressed cpio). Output: vmlinux, initramfs.cpio.
# Both are left uncompressed because the guest inflates far slower under TCG than the browser
# downloads (serve them with HTTP compression). Use ../build.sh, which wires the build contexts:
#
#   agent     optional directory containing a static webpod-agent binary (installed as
#             /sbin/webpod-agent and started by /init)
#   extra-ca  optional directory with *.crt files to trust during the build
#
# Derived from ktock/qemu-wasm examples/x86_64/image (GPL-2.0).

ARG BUSYBOX_VERSION=1.36.1
ARG E2FSPROGS_VERSION=1.47.1
ARG LINUX_VERSION=6.6.163
ARG LINUX_SHA256=08ca57ee614714958ffc6aa6451e34fb96fc398001e7e16ff7fc6dbfccb94688
ARG BUSYBOX_SHA256=b8cc24c9574d809e7279c3be349795c5d5ceb6fdf19ca709f80cde50e47de314
ARG E2FSPROGS_SHA256=0d2e0bf80935c3392b73a60dbff82d8a6ef7ea88b806c2eea964b6837d3fd6c2

FROM scratch AS extra-ca
FROM scratch AS agent

FROM ubuntu:22.04 AS busybox
ARG BUSYBOX_VERSION
ARG BUSYBOX_SHA256
ARG E2FSPROGS_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc-x86-64-linux-gnu linux-libc-dev-amd64-cross make gcc libc6-dev bzip2 wget ca-certificates cpio gzip
COPY --from=extra-ca / /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
# Reproducible: busybox's banner carries the build time otherwise.
ENV SOURCE_DATE_EPOCH=0
WORKDIR /work
RUN wget -q https://busybox.net/downloads/busybox-${BUSYBOX_VERSION}.tar.bz2 && \
    echo "${BUSYBOX_SHA256}  busybox-${BUSYBOX_VERSION}.tar.bz2" | sha256sum -c - && tar xjf busybox-${BUSYBOX_VERSION}.tar.bz2
WORKDIR /work/busybox-${BUSYBOX_VERSION}
RUN make CROSS_COMPILE=x86_64-linux-gnu- defconfig && \
    sed -i 's/^CONFIG_TC=y/# CONFIG_TC is not set/' .config && \
    make CROSS_COMPILE=x86_64-linux-gnu- LDFLAGS=--static -j"$(nproc)" && \
    make CROSS_COMPILE=x86_64-linux-gnu- LDFLAGS=--static CONFIG_PREFIX=/rootfs install
ARG E2FSPROGS_VERSION
RUN wget -q https://mirrors.edge.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v${E2FSPROGS_VERSION}/e2fsprogs-${E2FSPROGS_VERSION}.tar.gz && \
    echo "${E2FSPROGS_SHA256}  e2fsprogs-${E2FSPROGS_VERSION}.tar.gz" | sha256sum -c - && \
    tar xzf e2fsprogs-${E2FSPROGS_VERSION}.tar.gz && cd e2fsprogs-${E2FSPROGS_VERSION} && \
    ./configure --host=x86_64-linux-gnu CC=x86_64-linux-gnu-gcc LDFLAGS=-static --disable-nls \
      --disable-fuse2fs --disable-defrag --disable-imager --disable-resizer --disable-uuidd \
      --disable-debugfs --disable-e2initrd-helper --without-libarchive >/dev/null && \
    make -j"$(nproc)" libs >/dev/null && make -C misc mke2fs >/dev/null && \
    x86_64-linux-gnu-strip misc/mke2fs && install -m 755 misc/mke2fs /rootfs/sbin/mke2fs.e2fs
COPY init /rootfs/init
COPY pod-init /rootfs/etc/webpod-pod-init
COPY udhcpc /rootfs/etc/webpod-udhcpc
COPY --from=agent / /rootfs/sbin/
RUN rm -f /rootfs/sbin/mke2fs && mv /rootfs/sbin/mke2fs.e2fs /rootfs/sbin/mke2fs && \
    chmod 755 /rootfs/init /rootfs/etc/webpod-pod-init /rootfs/etc/webpod-udhcpc && \
    mkdir -p /rootfs/proc /rootfs/sys /rootfs/dev /rootfs/tmp /rootfs/run /rootfs/root /rootfs/etc /rootfs/mnt && \
    echo 'root:x:0:0:root:/root:/bin/sh' > /rootfs/etc/passwd && \
    echo 'webpod' > /rootfs/etc/hostname && \
    mkdir /out && cd /rootfs && find . -exec touch -h -d @0 {} + && \
    find . | LC_ALL=C sort | cpio -o -H newc --owner=0:0 --reproducible > /out/initramfs.cpio

FROM ubuntu:22.04 AS kernel
ARG LINUX_VERSION
ARG LINUX_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc-x86-64-linux-gnu make gperf flex bison bc libelf-dev ca-certificates gcc libc6-dev wget xz-utils
COPY --from=extra-ca / /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
WORKDIR /work
RUN wget -q https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-${LINUX_VERSION}.tar.xz && \
    echo "${LINUX_SHA256}  linux-${LINUX_VERSION}.tar.xz" | sha256sum -c - && \
    tar xJf linux-${LINUX_VERSION}.tar.xz && mv linux-${LINUX_VERSION} linux
WORKDIR /work/linux
COPY linux-x86_64.config .config
# Reproducible: no build time, user or host in the image (its sha256 binds snapshots).
ENV KBUILD_BUILD_TIMESTAMP=@0 KBUILD_BUILD_USER=webpod KBUILD_BUILD_HOST=webpod KBUILD_BUILD_VERSION=1
RUN make ARCH=x86 CROSS_COMPILE=x86_64-linux-gnu- olddefconfig && \
    make ARCH=x86 CROSS_COMPILE=x86_64-linux-gnu- -j"$(nproc)" vmlinux && \
    mkdir /out && x86_64-linux-gnu-strip -o /out/vmlinux vmlinux

FROM scratch
COPY --from=kernel /out/vmlinux /
COPY --from=busybox /out/initramfs.cpio /
