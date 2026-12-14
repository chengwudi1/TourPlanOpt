<script setup lang="ts">
import { ArrowRight, ShoppingBasket, X } from '@/components/icons'
import { useTripStore } from '@/stores/trip'

const store = useTripStore()
</script>

<template>
  <section v-if="store.stash.length" class="stash card" aria-label="想去清单">
    <div class="stash__head">
      <strong class="stash__title">
        <ShoppingBasket class="ic" :size="14" /> 想去清单
        <span class="stash__count tiny">{{ store.stash.length }}</span>
      </strong>
      <span class="tiny muted">暂存的备选地点，随时可排入当前天</span>
    </div>

    <ul class="stash__list">
      <li v-for="item in store.stash" :key="item.id" class="stash__item">
        <img
          v-if="item.photo_url"
          class="stash__photo"
          :src="item.photo_url"
          :alt="`${item.name} 的照片`"
          loading="lazy"
          referrerpolicy="no-referrer"
        />
        <div class="stash__info">
          <div class="stash__name">{{ item.name }}</div>
          <div v-if="item.address" class="tiny muted stash__addr">{{ item.address }}</div>
        </div>
        <div class="stash__actions">
          <button
            class="btn btn--sm"
            type="button"
            :title="`加入 ${store.currentDay?.title || '第 1 天'}`"
            @click="store.promoteFromStash(item)"
          >
            <ArrowRight class="ic" :size="13" /> 排进这一天
          </button>
          <button
            class="iconbtn stash__drop"
            type="button"
            title="从想去移除"
            aria-label="从想去移除"
            @click="store.stashRemove(item.id)"
          >
            <X :size="14" />
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.stash {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-style: dashed;
  border-color: var(--hairline);
}

.stash__head {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  align-items: baseline;
}

.stash__title {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  font-size: calc(13.5px * var(--fs-scale));
  color: var(--text);
}
.stash__title .ic {
  color: var(--ember);
}

.stash__count {
  padding: 1px 6px;
  font-size: calc(11px * var(--fs-scale));
  font-weight: 600;
  color: var(--ember-deep);
  background: var(--ember-soft);
  border-radius: var(--radius-pill);
}

.stash__list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.stash__item {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 7px 8px;
  background: var(--surface-2);
  border-radius: var(--radius-sm);
}

.stash__info {
  flex: 1;
  min-width: 0;
}

.stash__photo {
  flex: 0 0 auto;
  width: 42px;
  height: 42px;
  object-fit: cover;
  border-radius: var(--radius-xs);
  background: var(--surface-3);
}

.stash__name {
  overflow: hidden;
  font-size: calc(13.5px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stash__addr {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stash__actions {
  display: flex;
  flex: 0 0 auto;
  gap: 4px;
  align-items: center;
}

.stash__drop {
  width: 28px;
  height: 28px;
  color: var(--text-3);
}
.stash__drop:hover {
  color: var(--danger);
  background: var(--danger-soft);
}

@media (max-width: 860px) {
  .stash__item {
    min-height: 54px;
  }
  .stash__drop {
    width: 32px;
    height: 32px;
  }
}
</style>
