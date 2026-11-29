# Guest image for the QEMU-Wasm engine: Linux kernel (bzImage) and a busybox initramfs.
# Output: bzImage, initramfs.cpio.gz. Use ../build.sh, which wires the build contexts:
#
#   agent     optional directory containing a static webpod-agent binary (installed as
#             /sbin/webpod-agent and started by /init)
#   extra-ca  optional directory with *.crt files to trust during the build
#
# Derived from ktock/qemu-wasm examples/x86_64/image (GPL-2.0).

ARG BUSYBOX_VERSION=1.36.1
ARG LINUX_VERSION=v6.1

FROM scratch AS extra-ca
FROM scratch AS agent

FROM ubuntu:22.04 AS busybox
ARG BUSYBOX_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc-x86-64-linux-gnu linux-libc-dev-amd64-cross make gcc libc6-dev bzip2 wget ca-certificates cpio gzip
COPY --from=extra-ca / /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
WORKDIR /work
RUN wget -q https://busybox.net/downloads/busybox-${BUSYBOX_VERSION}.tar.bz2 && tar xjf busybox-${BUSYBOX_VERSION}.tar.bz2
WORKDIR /work/busybox-${BUSYBOX_VERSION}
RUN make CROSS_COMPILE=x86_64-linux-gnu- defconfig && \
    sed -i 's/^CONFIG_TC=y/# CONFIG_TC is not set/' .config && \
    make CROSS_COMPILE=x86_64-linux-gnu- LDFLAGS=--static -j"$(nproc)" && \
    make CROSS_COMPILE=x86_64-linux-gnu- LDFLAGS=--static CONFIG_PREFIX=/rootfs install
COPY init /rootfs/init
COPY --from=agent / /rootfs/sbin/
RUN chmod 755 /rootfs/init && \
    mkdir -p /rootfs/proc /rootfs/sys /rootfs/dev /rootfs/tmp /rootfs/run /rootfs/root /rootfs/etc && \
    echo 'root:x:0:0:root:/root:/bin/sh' > /rootfs/etc/passwd && \
    echo 'webpod' > /rootfs/etc/hostname && \
    mkdir /out && cd /rootfs && find . | cpio -o -H newc --owner=0:0 | gzip -9 > /out/initramfs.cpio.gz

FROM ubuntu:22.04 AS kernel
ARG LINUX_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends \
      gcc-x86-64-linux-gnu git make gperf flex bison bc libelf-dev ca-certificates gcc libc6-dev
COPY --from=extra-ca / /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
WORKDIR /work
RUN git clone -b ${LINUX_VERSION} --depth 1 https://github.com/torvalds/linux
WORKDIR /work/linux
COPY linux-x86_64.config .config
RUN make ARCH=x86 CROSS_COMPILE=x86_64-linux-gnu- olddefconfig && \
    make ARCH=x86 CROSS_COMPILE=x86_64-linux-gnu- -j"$(nproc)" bzImage && \
    mkdir /out && cp arch/x86/boot/bzImage /out/bzImage

FROM scratch
COPY --from=kernel /out/bzImage /
COPY --from=busybox /out/initramfs.cpio.gz /
