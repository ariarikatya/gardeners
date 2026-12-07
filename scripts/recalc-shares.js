const prisma = require('../lib/prisma').default;
const { calculateOrderSplit, DEFAULT_GARDENER_PERCENT } = require('../lib/money');

const MIGRATE_PERCENTS = process.env.MIGRATE_PERCENTS === 'true';
const APPLY = process.env.APPLY === 'true';

async function phase1MigratePercents() {
  console.log('\n=== ФАЗА 1: Миграция bonusPercent → writeoffPercent ===');
  console.log(`MIGRATE_PERCENTS=${MIGRATE_PERCENTS}, APPLY=${APPLY}`);

  const gardeners = await prisma.gardener.findMany({
    where: {
      bonusPercent: { gt: 0 },
      OR: [
        { writeoffPercent: 0 },
        { writeoffPercent: null }
      ]
    },
    select: { id: true, name: true, bonusPercent: true, writeoffPercent: true }
  });

  if (gardeners.length === 0) {
    console.log('Садовников для миграции не найдено.');
    return;
  }

  console.log('\nТаблица «до/после»:');
  console.log('ID | Имя | bonusPercent (до) | writeoffPercent (до) → bonusPercent (после) | writeoffPercent (после)');
  console.log('---|-----|-------------------|----------------------|-----------------------------|-----------------------');

  for (const g of gardeners) {
    const newWriteoffPercent = 100 - Number(g.bonusPercent);
    const newBonusPercent = 0;

    console.log(`${g.id} | ${g.name} | ${g.bonusPercent} | ${g.writeoffPercent} → ${newBonusPercent} | ${newWriteoffPercent}`);

    if (MIGRATE_PERCENTS && APPLY) {
      await prisma.gardener.update({
        where: { id: g.id },
        data: {
          bonusPercent: newBonusPercent,
          writeoffPercent: newWriteoffPercent
        }
      });
    }
  }

  if (MIGRATE_PERCENTS && !APPLY) {
    console.log('\n⚠️  Сухой прогон (dry-run). Для применения запустите с APPLY=true');
  } else if (MIGRATE_PERCENTS && APPLY) {
    console.log('\n✅ Фаза 1 применена.');
  } else {
    console.log('\nℹ️  Фаза 1 отключена. Включите MIGRATE_PERCENTS=true для запуска.');
  }
}

async function phase2RecalcOrders() {
  console.log('\n=== ФАЗА 2: Пересчёт employeeSalary / companyShare по заказам ===');
  console.log(`APPLY=${APPLY}`);

  const orders = await prisma.order.findMany({
    where: {
      priceFact: { gt: 0 },
      gardener: { writeoffPercent: { gt: 0 } }
    },
    include: { gardener: { select: { id: true, name: true, writeoffPercent: true } } }
  });

  if (orders.length === 0) {
    console.log('Заказов для пересчёта не найдено.');
    return;
  }

  console.log('\nТаблица «старое/новое»:');
  console.log('OrderID | Gardener | priceFact | writeoff% | employeeSalary (старое) → (новое) | companyShare (старое) → (новое)');
  console.log('--------|----------|-----------|-----------|-----------------------------------|---------------------------------');

  let changed = 0;
  for (const o of orders) {
    const { employeeSalary: newSalary, companyShare: newShare } = calculateOrderSplit(o.priceFact, o.gardener.writeoffPercent);
    const oldSalary = o.employeeSalary;
    const oldShare = o.companyShare;

    const salaryChanged = Math.round(oldSalary) !== Math.round(newSalary);
    const shareChanged = Math.round(oldShare) !== Math.round(newShare);

    if (salaryChanged || shareChanged) {
      changed++;
      console.log(`${o.id} | ${o.gardener.name} | ${o.priceFact} | ${o.gardener.writeoffPercent} | ${oldSalary} → ${newSalary} | ${oldShare} → ${newShare}`);

      if (APPLY) {
        await prisma.order.update({
          where: { id: o.id },
          data: { employeeSalary: newSalary, companyShare: newShare }
        });
      }
    }
  }

  if (changed === 0) {
    console.log('Изменений не требуется — все заказы уже соответствуют текущим долям.');
  } else if (!APPLY) {
    console.log(`\n⚠️  Сухой прогон (dry-run). Заказов к изменению: ${changed}. Для применения запустите с APPLY=true`);
  } else {
    console.log(`\n✅ Фаза 2 применена. Обновлено заказов: ${changed}`);
  }
}

async function main() {
  console.log('🔧 Скрипт пересчёта долей фирмы/садовника');
  console.log('Переменные окружения:');
  console.log('  MIGRATE_PERCENTS=true  — включить фазу 1 (миграция bonusPercent → writeoffPercent)');
  console.log('  APPLY=true             — применить изменения (по умолчанию — сухой прогон)');

  try {
    if (MIGRATE_PERCENTS) {
      await phase1MigratePercents();
    } else {
      console.log('\n=== ФАЗА 1: Пропущена (MIGRATE_PERCENTS не установлен) ===');
    }

    await phase2RecalcOrders();

    console.log('\n🏁 Готово.');
  } catch (error) {
    console.error('❌ Ошибка:', error.message);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main();