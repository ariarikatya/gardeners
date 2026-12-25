import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { verifyToken } from '@/lib/jwt';
import amoApi from '@/lib/amoApi';
import { calculateOrderSplit } from '@/lib/money';
import { getIdempotencyKey, getCachedIdempotencyResponse, setCachedIdempotencyResponse } from '@/lib/idempotency';


async function checkGardener(req) {
  const authHeader = req.headers?.get ? req.headers.get('authorization') : null;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const cookieToken = req.cookies?.get ? req.cookies.get('token')?.value : null;

  let payload = cookieToken ? await verifyToken(cookieToken) : null;
  if (!payload && bearerToken) {
    payload = await verifyToken(bearerToken);
  }

  if (!payload) return { error: 'Unauthorized', status: 401 };
  if (payload.role !== 'GARDENER') return { error: 'Forbidden', status: 403 };
  return { payload };
}

export async function GET(req) {
  const auth = await checkGardener(req);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const payload = auth.payload;

  // Показываем только активные заказы: Новые, Перенос (запрос от садовника), Выполнен
  // Скрываем: Отказ, Перенесен (уже перенесен диспетчером)
  const [orders, dayOffs] = await Promise.all([
    prisma.order.findMany({
      where: {
        gardenerId: payload.gardenerId,
        status: {
          in: ['Новый заказ', 'Перенос', 'Выполнен']
        }
      },
      include: { service: true },
      orderBy: { date: 'asc' },
    }),
    prisma.dayOff.findMany({
      where: { gardenerId: payload.gardenerId },
    })
  ]);

  return NextResponse.json({ orders, dayOffs });
}

export async function PUT(req) {
  const auth = await checkGardener(req);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const payload = auth.payload;

  const idempotencyKey = getIdempotencyKey(req);
  const cached = await getCachedIdempotencyResponse(idempotencyKey);
  if (cached) {
    return NextResponse.json(cached.body, { status: cached.status });
  }

  const { id, action, transferRequestedDate, refusalReason, priceFact, photoBefore, photoAfter, photoAct, cardFilledAt, clientCalledAt, callStatus, portfolioPhotos, completionComment } = await req.json();

  const order = await prisma.order.findUnique({ where: { id } });
  if (!order || order.gardenerId !== payload.gardenerId) {
    return NextResponse.json({ error: 'Заказ не найден' }, { status: 404 });
  }

  let data = {};
  let commentToNote = null;

  if (action === 'transfer') {
    if (!transferRequestedDate) {
      return NextResponse.json({ error: 'Укажите желаемую дату клиента' }, { status: 400 });
    }
    data = { status: 'Перенос', transferRequestedDate: new Date(transferRequestedDate) };
  } else if (action === 'refuse') {
    if (!refusalReason || !refusalReason.trim()) {
      return NextResponse.json({ error: 'Укажите причину отказа' }, { status: 400 });
    }
    data = { status: 'Отказ', refusalReason: refusalReason.trim() };
  } else if (action === 'complete') {
    const amount = parseFloat(priceFact);
    if (!amount || amount <= 0) {
      return NextResponse.json({ error: 'Укажите фактическую сумму заказа' }, { status: 400 });
    }

    // allow multiple photos: accept string or array; store arrays as JSON strings
    const normalizePhotos = (p) => {
      if (!p) return null;
      if (Array.isArray(p)) return JSON.stringify(p);
      if (typeof p === 'string' && p.trim().startsWith('[')) return p; // already json
      return String(p);
    };

    const beforeVal = normalizePhotos(photoBefore);
    const afterVal = normalizePhotos(photoAfter);
    const actVal = normalizePhotos(photoAct);

    if (!beforeVal || !afterVal || !actVal) {
      return NextResponse.json({ error: 'Прикрепите фото: до, после и акт/документ' }, { status: 400 });
    }

    const gardener = await prisma.gardener.findUnique({ where: { id: payload.gardenerId } });
    const { employeeSalary, companyShare } = calculateOrderSplit(amount, gardener?.writeoffPercent);

    const commentTrimmed = typeof completionComment === 'string' ? completionComment.trim().slice(0, 2000) : '';
    const finalComment = commentTrimmed.length > 0 ? commentTrimmed : (order.completionComment ?? null);
    if (commentTrimmed.length > 0) {
      commentToNote = commentTrimmed;
    }

    data = {
      status: 'Выполнен',
      priceFact: amount,
      companyShare,
      employeeSalary,
      photoBefore: beforeVal,
      photoAfter: afterVal,
      photoAct: actVal,
      completionComment: finalComment
    };

    // Обработка портфолио
    if (Array.isArray(portfolioPhotos) && portfolioPhotos.length > 0) {
      try {
        const gardener = await prisma.gardener.findUnique({ where: { id: payload.gardenerId } });
        if (gardener) {
          let existingWorks = [];
          if (gardener.works) {
            if (Array.isArray(gardener.works)) {
              existingWorks = gardener.works;
            } else if (typeof gardener.works === 'string') {
              try { existingWorks = JSON.parse(gardener.works); } catch (e) { existingWorks = []; }
            }
          }

          const targetTitle = order.address || 'Работа по заказу';
          const existingWorkIndex = existingWorks.findIndex(w => w.title && w.title.trim() === targetTitle.trim());

          if (existingWorkIndex !== -1) {
            const currentWork = existingWorks[existingWorkIndex];
            const currentImages = currentWork.images && Array.isArray(currentWork.images) ? currentWork.images : currentWork.image ? [currentWork.image] : [];
            const mergedImages = [...currentImages];

            portfolioPhotos.forEach(pUrl => {
              if (pUrl && !mergedImages.includes(pUrl)) {
                mergedImages.push(pUrl);
              }
            });

            existingWorks[existingWorkIndex] = {
              ...currentWork,
              images: mergedImages,
              image: mergedImages[0] || ''
            };
          } else {
            // Исключить дубликаты из portfolioPhotos
            const uniquePortfolioPhotos = Array.from(new Set(portfolioPhotos));
            existingWorks.push({
              title: targetTitle.trim(),
              images: uniquePortfolioPhotos,
              image: uniquePortfolioPhotos[0] || ''
            });
          }

          await prisma.gardener.update({
            where: { id: payload.gardenerId },
            data: { works: existingWorks }
          });
        }
      } catch (err) {
        console.error('Failed to update gardener works portfolio on order complete:', err);
      }
    }
  } else if (action === 'mark_card') {
    // gardener marked that he filled card
    data = { cardFilledAt: cardFilledAt ? new Date(cardFilledAt) : new Date() };
  } else if (action === 'mark_call') {
    data = { clientCalledAt: clientCalledAt ? new Date(clientCalledAt) : new Date() };
    if (callStatus !== undefined) data.callStatus = callStatus;
  } else if (action === 'update_comment') {
    const commentTrimmed = typeof completionComment === 'string' ? completionComment.trim().slice(0, 2000) : '';
    const finalComment = commentTrimmed.length > 0 ? commentTrimmed : (order.completionComment ?? null);
    if (commentTrimmed.length > 0) {
      commentToNote = commentTrimmed;
    }
    data = { completionComment: finalComment };
  } else {
    return NextResponse.json({ error: 'Неизвестное действие' }, { status: 400 });
  }

  const updated = await prisma.order.update({ where: { id }, data });

  // Обновляем сделку в amoCRM в соответствии со сменой статуса
  try {
    if (updated.amoDealId && process.env.AMO_REFRESH_TOKEN && process.env.AMO_SUBDOMAIN) {
      const svc = updated.serviceId ? (await prisma.service.findUnique({ where: { id: updated.serviceId } })).name : '';
      if (data.status === 'Отказ') {
        await amoApi.updateLeadStage(updated.amoDealId, svc, 'refusal');
        if (updated.refusalReason) await amoApi.addNoteToLead(updated.amoDealId, 'Отказ: ' + updated.refusalReason);
      } else if (data.status === 'Выполнен' || data.status === 'Выполнено') {
        await amoApi.updateLeadStage(updated.amoDealId, svc, 'complete');
        try {
          const price = Number(updated.priceFact || updated.priceContract || 0);
          await amoApi.apiRequest('/api/v4/leads', { method: 'PATCH', body: JSON.stringify([{ id: Number(updated.amoDealId), price }]) });
          console.log('[external-amocrm] price', updated.amoDealId, price, 'Выполнен');
        } catch (e) { console.error('[external-amocrm] price patch failed:', e.message); }
        try {
          const g = await prisma.gardener.findUnique({ where: { id: payload.gardenerId } });
          if (g && g.name) await amoApi.setLeadExecutor(updated.amoDealId, g.name, 'Выполнен');
        } catch (e) { console.error('[external-amocrm] executor failed:', e.message); }
        try {
          if (updated.amoDealId) {
            const lead = await amoApi.apiRequest('/api/v4/leads/' + updated.amoDealId + '?with=contacts');
            const contactId = lead?._embedded?.contacts?.[0]?.id;
            if (contactId) {
              await amoApi.setContactClientFields(contactId, {
                phone: updated.clientPhone,
                address: updated.address,
                district: updated.district,
              });
            }
          }
        } catch (e) {
          console.error('[external-amocrm] setContactClientFields failed:', e.message);
        }
        try {
          const workTypes = svc ? [svc] : [];
          if (workTypes.length > 0) await amoApi.setLeadWorkTypes(updated.amoDealId, workTypes, 'Выполнен');
        } catch (e) { console.error('[external-amocrm] worktypes failed:', e.message); }
        // photo note
        try {
          const parse = (v) => { try { return Array.isArray(v) ? v : (typeof v === 'string' ? JSON.parse(v) : []); } catch { return []; } };
          const before = parse(updated.photoBefore); const after = parse(updated.photoAfter); const act = parse(updated.photoAct);
          const base = 'https://anemonagro.ru';
          const beforeUrls = before.filter(Boolean).map(p => base + p);
          const afterUrls = after.filter(Boolean).map(p => base + p);
          const actUrls = act.filter(Boolean).map(p => base + p);
          const groups = [];
          if (beforeUrls.length) groups.push('До: ' + beforeUrls.join(', '));
          if (afterUrls.length) groups.push('После: ' + afterUrls.join(', '));
          if (actUrls.length) groups.push('Акт: ' + actUrls.join(', '));
          if (groups.length) await amoApi.addNoteToLead(updated.amoDealId, 'Фотоотчёт и акт: ' + groups.join(' | '));
        } catch (e) { console.error('[external-amocrm] photo note failed:', e.message); }
        // task reminder
        try {
          const leadRes = await amoApi.apiRequest(`/api/v4/leads/${updated.amoDealId}`);
          const responsibleUserId = leadRes?.responsible_user_id;
          const tasksRes = await amoApi.apiRequest(`/api/v4/tasks?filter[entity_id]=${updated.amoDealId}&filter[entity_type]=leads&limit=50`);
          const existingTasks = tasksRes?._embedded?.tasks || [];
          const hasReminder = existingTasks.some(t => String(t.text || '').startsWith('Связаться с клиентом через год'));
          if (!hasReminder) {
            await amoApi.apiRequest('/api/v4/tasks', { method: 'POST', body: JSON.stringify([{ task_type_id: 1, text: 'Связаться с клиентом через год: повторная обрезка/обслуживание', complete_till: Math.floor((Date.now() + 365*24*60*60*1000)/1000), entity_id: Number(updated.amoDealId), entity_type: 'leads', responsible_user_id: responsibleUserId }]) });
          }
        } catch (e) { console.error('[external-amocrm] task failed:', e.message); }
      } else if (data.status === 'Перенос') {
        // При запросе переноса можно добавить заметку
        if (data.transferRequestedDate) await amoApi.addNoteToLead(updated.amoDealId, 'Запрошен перенос на: ' + new Date(data.transferRequestedDate).toISOString().split('T')[0]);
      } else if (data.status === 'Новый заказ') {
        await amoApi.updateLeadStage(updated.amoDealId, svc, 'reset');
      }

      if (commentToNote) {
        await amoApi.addNoteToLead(updated.amoDealId, 'Комментарий садовника: ' + commentToNote);
      }
    }
  } catch (e) {
    console.error('[external-amocrm] Failed updating amo lead on gardener action:', e.message);
  }

  const responseBody = { order: updated };
  await setCachedIdempotencyResponse(idempotencyKey, 200, responseBody);
  return NextResponse.json(responseBody);
}
