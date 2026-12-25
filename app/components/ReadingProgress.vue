<template>
  <div class="reading-progress" aria-hidden="true" />
</template>

<style scoped>
@supports (animation-timeline: scroll()) {
  .reading-progress {
    position: fixed;
    inset: env(safe-area-inset-top) 0 auto;
    height: 3px;
    z-index: 60;
    background: var(--accent);
    transform-origin: left;
    animation: progress linear both;
    animation-timeline: scroll(root);
  }
  @keyframes progress {
    from { transform: scaleX(0) }
    to { transform: scaleX(1) }
  }
}
</style>
