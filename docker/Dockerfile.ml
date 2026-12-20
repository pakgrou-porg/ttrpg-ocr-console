# ─── Kodex ML image ──────────────────────────────────────────────────────────
# Provides the *environment* only: ROCm + a pinned Python venv with the training
# and inference stack. Application code, model cache and datasets are supplied at
# runtime via the /home/karlm bind mount (see docker-compose.ml.yml), so code
# changes never require an image rebuild.
#
# Base carries torch/torchvision/torchaudio + all amd-torch-device-* kernels.
# Do NOT reinstall those here — see docker/requirements-ml.txt.
#
# Build:
#   docker build -f docker/Dockerfile.ml -t kodex-ml:latest .
#
# GPU note: never set HSA_OVERRIDE_GFX_VERSION. The R9700 is gfx1201 and the
# ROCm 7.14 base supports it natively; the override was a stale workaround.

FROM rocm/pytorch:rocm7.14_ubuntu24.04_py3.12_pytorch_release_2.12.0

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Isolated venv so we never shadow the base image's torch install.
RUN python3 -m venv --system-site-packages /opt/venv

COPY docker/requirements-ml.txt /tmp/requirements-ml.txt

# --upgrade-strategy only-if-needed keeps the base image's ROCm torch/torchvision
# satisfied instead of pulling PyPI wheels over the top of them.
RUN /opt/venv/bin/pip install --upgrade pip wheel setuptools \
 && /opt/venv/bin/pip install --upgrade-strategy only-if-needed \
      -r /tmp/requirements-ml.txt \
 && rm -f /tmp/requirements-ml.txt

# Guard: fail the build loudly if the ROCm torch was replaced by a non-ROCm wheel.
RUN python3 -c "import torch, sys; \
assert '+rocm' in torch.__version__, f'torch {torch.__version__} is not a ROCm build'; \
print('torch', torch.__version__, 'OK (ROCm)')" \
 && python3 -c "import unsloth, transformers, trl, peft, datasets, accelerate; \
print('ml layer OK: unsloth', unsloth.__version__, '| transformers', transformers.__version__)"

# Never inherit a stale gfx override from a parent layer.
ONBUILD RUN unset HSA_OVERRIDE_GFX_VERSION || true

WORKDIR /home/karlm

# Default keeps the container alive for interactive training use.
# The worker service overrides this in docker-compose.ml.yml.
CMD ["sleep", "infinity"]
