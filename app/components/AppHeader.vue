<script setup lang="ts">
const { theme, init, cycle } = useTheme()
const { size, init: initFont, increase, decrease } = useFontSize()
const { brightness, init: initBright, increase: brightUp, decrease: brightDown } = useBrightness()
const settings = ref<HTMLDialogElement>()
onMounted(() => {
  init()
  initFont()
  initBright()
})
</script>

<template>
  <header class="mast">
    <div class="wrap">
      <a href="/" class="brand"><img src="/favicon.svg" width="36" height="36" alt="">Learn</a>
      <button aria-label="Reading settings" @click="settings?.showModal()"><Icon name="ph:sliders-horizontal" size="22"/>Settings</button>
    </div>
    <dialog ref="settings" aria-labelledby="preferences" closedby="any">
      <div><h2 id="preferences">Reading settings</h2><button aria-label="Close" @click="settings?.close()"><Icon name="ph:x" /></button></div>
      <div>Theme<button class="capitalize" @click="cycle">{{ theme }} <Icon name="ph:arrows-clockwise"/></button></div>
      <div>Text size<button aria-label="Decrease text size" :disabled="size <= 14" @click="decrease">−</button>{{ size }}<button aria-label="Increase text size" :disabled="size >= 28" @click="increase">+</button></div>
      <div v-if="theme === 'dark'">Brightness<button aria-label="Dim" :disabled="brightness <= 40" @click="brightDown">−</button>{{ brightness }}%<button aria-label="Brighten" :disabled="brightness >= 100" @click="brightUp">+</button></div>
    </dialog>
  </header>
</template>
