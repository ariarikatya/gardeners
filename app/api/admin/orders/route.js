import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { verifyToken } from '@/lib/jwt';
import { forwardToAmo } from '@/lib/amo';
import amoApi from '@/lib/amoApi';
import { sendVkMessage, getSiteUrl, notifyAuction } from '@/lib/vkApi';
import { sendToRoles, sendToUser, sendToUsers, sendToAll } from '@/lib/webPush';
import { calculateOrderSplit } from '@/lib/money';
import { toDateKey } from '@/lib/dates';
import { getIdempotencyKey, getCachedIdempotencyResponse, setCachedIdempotencyResponse } from '@/lib/idempotency';

async function getStopBlock(gardenerId, dateLike) {
  if (!gardenerId || !dateLike) return null;
  const key = toDateKey(dateLike);
  if (!key) return null;
  const gte = new Date(key + 'T00:00:00.000Z');
  const lte = new Date(key + 'T23:59:59.999Z');
  return prisma.blockedDay.findFirst({
    where: { gardenerId, date: { gte, lte } },
  });
}

async function checkAuctionAlreadyPushed(orderId) {
  if (!orderId) return { alreadyPushed: false, alreadyPushedUserIds: new Set(), deliveredCount: 0, failedCount: 0 };
  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);

  function unwrapPayload(raw) {
    let current = raw;
    while (typeof current === 'string') {
      try {
        current = JSON.parse(current);
      } catch (e) {
        break;
      }
    }
    return current || {};
  }

  const alreadyPushedUserIds = new Set();
  let deliveredCount = 0;
  let failedCount = 0;

  try {
    let recentLogs = [];
    try {
      recentLogs = await prisma.clientPushLog.findMany({
        where: {
          event: 'push_send_result',
          createdAt: { gte: tenMinutesAgo },
          payload: { path: ['orderId'], equals: String(orderId) },
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      });
    } catch (pathFilterErr) {
      recentLogs = await prisma.clientPushLog.findMany({
        where: {
          event: 'push_send_result',
          createdAt: { gte: tenMinutesAgo },
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      });
    }

    for (const log of recentLogs) {
      try {
        const logDate = log.createdAt ? new Date(log.createdAt) : null;
        if (logDate && logDate < tenMinutesAgo) {
          continue;
        }

        const payload = unwrapPayload(log.payload);
        const isAuctionTitle = payload.title === '❗ Объявлен аукцион!';
        if (!isAuctionTitle) {
          continue;
        }

        const logOrderId = payload.orderId ? String(payload.orderId) : null;
        const isMatchingOrder = logOrderId === String(orderId);
        const isGardenerRole = payload.role === 'GARDENER';

        if (isMatchingOrder && isGardenerRole) {
          const isSuccess = typeof payload.statusCode === 'number' && payload.statusCode >= 200 && payload.statusCode < 300;
          if (isSuccess) {
            deliveredCount++;
            if (log.userId) {
              alreadyPushedUserIds.add(log.userId);
            }
          } else {
            failedCount++;
          }
        }
      } catch (e) {}
    }
  } catch (err) {
    console.error('[checkAuctionAlreadyPushed] Database query error:', err.message);
    return { alreadyPushed: false, alreadyPushedUserIds: new Set(), deliveredCount: 0, failedCount: 0 };
  }

  const alreadyPushed = deliveredCount > 0 || alreadyPushedUserIds.size > 0;
  return { alreadyPushed, alreadyPushedUserIds, deliveredCount, failedCount };
}


const ADMIN_PANEL_URL = 'https://anemonagro.ru/admin';

async function checkAdmin(req) {
  const token = req.cookies.get('token')?.value;
  if (!token) return { error: 'Сессия истекла', status: 401 };
  const payload = await verifyToken(token);
  if (!payload) return { error: 'Сессия истекла', status: 401 };
  if (payload.role !== 'ADMIN' && payload.role !== 'LEADER') return { error: 'Недостаточно прав', status: 403 };
  return { payload };
}

export async function GET(req) {
  const auth = await checkAdmin(req);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { searchParams } = new URL(req.url);
  const idParam = searchParams.get('id');
  const startParam = searchParams.get('start');
  const endParam = searchParams.get('end');

  if (idParam) {
    const order = await prisma.order.findUnique({
      where: { id: idParam },
      include: { gardener: true, service: true },
    });
    return NextResponse.json({ order, orders: order ? [order] : [] });
  }

  const where = {};
  if (startParam || endParam) {
    where.date = {};
    if (startParam) where.date.gte = new Date(startParam);
    if (endParam) where.date.lte = new Date(endParam);
  }

  const [orders, dayComments] = await Promise.all([
    prisma.order.findMany({
      where,
      select: {
        id: true,
        date: true,
        clientName: true,
        address: true,
        district: true,
        clientPhone: true,
        description: true,
        priceContract: true,
        priceFact: true,
        employeeSalary: true,
        companyShare: true,
        status: true,
        comment: true,
        refusalReason: true,
        gardenerId: true,
        serviceId: true,
        serviceIds: true,
        isCash: true,
        orderMedia: true,
        wasAuction: true,
        amoDealId: true,
        gardener: { select: { id: true, name: true } },
        service: { select: { id: true, name: true } },
      },
    }),
    prisma.gardenerDayComment.findMany({
      where: (startParam || endParam) ? {
        date: {
          ...(startParam ? { gte: new Date(startParam) } : {}),
          ...(endParam ? { lte: new Date(endParam) } : {}),
        }
      } : {},
      select: {
        id: true,
        date: true,
        gardenerId: true,
        text: true,
        completed: true,
        gardener: { select: { name: true } },
      },
      orderBy: { date: 'asc' },
    }),
  ]);

  const formattedDayComments = (dayComments || []).map((c) => ({
    id: c.id,
    date: c.date,
    gardenerId: c.gardenerId,
    gardenerName: c.gardener?.name || null,
    text: c.text,
    completed: c.completed,
  }));

  return NextResponse.json({ orders, dayComments: formattedDayComments });
}

export async function POST(req) {
  const auth = await checkAdmin(req);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const idempotencyKey = getIdempotencyKey(req);
  if (idempotencyKey) {
    const cached = await getCachedIdempotencyResponse(idempotencyKey);
    if (cached) return NextResponse.json(cached.body, { status: cached.status });
  }

  const body = await req.json();
  if (body.id && String(body.id).startsWith('tmp_')) {
    delete body.id;
  }
  const { date, gardenerId, serviceId, clientName, address, district, clientPhone, description, priceContract, priceFact, employeeSalary, companyShare, comment, refusalReason, status, fromLead, serviceIds, isCash, leadId, webLeadId, orderMedia } = body;

  const orderDate = new Date(date);
  const days = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
  const dayOfWeek = days[orderDate.getDay()];

  if (gardenerId) {
    const isBlocked = await getStopBlock(gardenerId, orderDate);
    if (isBlocked) {
      return NextResponse.json({ error: 'На этот день для данного мастера установлена блокировка ("СТОП"). Запись невозможна.' }, { status: 400 });
    }
  }

  let leadAmoDealId = null;
  const targetLeadId = leadId || webLeadId;
  if (targetLeadId) {
    const lead = await prisma.webLead.findUnique({
      where: { id: targetLeadId },
    });
    if (lead && lead.amoDealId) {
      leadAmoDealId = lead.amoDealId;
      console.log('Копирую amoDealId из WebLead:', leadAmoDealId);
    }
  } else if (fromLead && clientPhone) {
    const phoneClean = String(clientPhone).trim();
    const lead = await prisma.webLead.findFirst({
      where: { phone: phoneClean },
      orderBy: { createdAt: 'desc' },
    });
    if (lead && lead.amoDealId) {
      leadAmoDealId = lead.amoDealId;
      console.log('Копирую amoDealId из WebLead:', leadAmoDealId);
    }
  }

  try {
    let sal = parseFloat(employeeSalary) || 0;
    let share = parseFloat(companyShare) || 0;

    if ((sal <= 0 || share <= 0) && gardenerId) {
      const price = parseFloat(priceFact) || parseFloat(priceContract) || 0;
      if (price > 0) {
        const g = await prisma.gardener.findUnique({ where: { id: gardenerId } });
        if (g) {
          const split = calculateOrderSplit(price, g.writeoffPercent);
          if (sal <= 0) sal = split.employeeSalary;
          if (share <= 0) share = split.companyShare;
        }
      }
    }

    // Защита от повторного создания заказа при повторе запроса/amoCRM фолбэке
    let order = null;
    if (leadAmoDealId) {
      order = await prisma.order.findFirst({
        where: { amoDealId: leadAmoDealId, date: orderDate },
      });
    } else if (clientPhone && address) {
      order = await prisma.order.findFirst({
        where: {
          clientPhone: String(clientPhone).trim(),
          address: String(address).trim(),
          date: orderDate,
        },
      });
    }

    if (!order) {
      order = await prisma.order.create({
        data: {
          date: orderDate,
          dayOfWeek,
          clientName,
          address,
          district: district || null,
          clientPhone,
          description,
          priceContract: parseFloat(priceContract) || 0,
          priceFact: parseFloat(priceFact) || 0,
          employeeSalary: sal,
          companyShare: share,
          status: status || 'Новый заказ',
          comment,
          refusalReason: refusalReason || null,
          gardenerId: gardenerId || null,
          serviceId: serviceId || null,
          serviceIds: serviceIds ? JSON.stringify(serviceIds) : null,
          isCash: typeof isCash === 'boolean' ? isCash : true,
          amoDealId: leadAmoDealId,
          orderMedia: orderMedia ? (typeof orderMedia === 'string' ? orderMedia : JSON.stringify(orderMedia)) : null,
        },
      });
    }

    // Web push notifications for dispatchers & gardeners (fire-and-forget)
    (async () => {
      try {
        let serviceName = '';
        if (order.serviceId) {
          const svc = await prisma.service.findUnique({ where: { id: order.serviceId } });
          if (svc) serviceName = svc.name;
        }
        const dateStr = order.date ? new Date(order.date).toISOString().split('T')[0] : '';
        const bodyParts = [
          serviceName ? `Услуга: ${serviceName}` : null,
          `Дата: ${dateStr}`,
          order.district ? `Район: ${order.district}` : null,
          order.address ? `Адрес: ${order.address}` : null,
        ].filter(Boolean).join(', ');

        if (order.status === 'Аукцион') {
          const pushCheck = await checkAuctionAlreadyPushed(order.id);

          let targetServiceIds = [];
          if (order.serviceIds) {
            try {
              const parsed = typeof order.serviceIds === 'string' ? JSON.parse(order.serviceIds) : order.serviceIds;
              if (Array.isArray(parsed)) targetServiceIds = parsed.filter(Boolean);
            } catch (e) {
              if (typeof order.serviceIds === 'string' && order.serviceIds.trim()) targetServiceIds = [order.serviceIds.trim()];
            }
          }
          if (order.serviceId && !targetServiceIds.includes(order.serviceId)) {
            targetServiceIds.push(order.serviceId);
          }

          let targetUserIds = [];
          let fallbackAll = false;
          if (targetServiceIds.length > 0) {
            try {
              const matchingUsers = await prisma.user.findMany({
                where: {
                  role: 'GARDENER',
                  OR: [
                    { gardener: { services: { some: { id: { in: targetServiceIds } } } } },
                    { gardener: { services: { none: {} } } },
                    { gardener: null },
                  ],
                },
                select: { id: true },
              });
              targetUserIds = Array.from(new Set(matchingUsers.map((u) => u.id)));
            } catch (queryErr) {
              console.error('[AuctionPush] Error querying matching gardener users:', queryErr.message);
            }
          }

          if (gardenerId) {
            try {
              const g = await prisma.gardener.findUnique({ where: { id: gardenerId } });
              if (g && g.partnerId) {
                const pUser = await prisma.user.findFirst({ where: { gardenerId: g.partnerId } });
                if (pUser && !targetUserIds.includes(pUser.id)) {
                  targetUserIds.push(pUser.id);
                }
              }
            } catch (pErr) {}
          }

          // Исключаем садовников, которые уже успешно получили этот пуш за последние 10 минут
          if (pushCheck.alreadyPushedUserIds && pushCheck.alreadyPushedUserIds.size > 0) {
            targetUserIds = targetUserIds.filter((uid) => !pushCheck.alreadyPushedUserIds.has(uid));
          }

          if (pushCheck.alreadyPushed && targetUserIds.length === 0 && targetServiceIds.length > 0) {
            console.log(
              `[AuctionPush] orderId=${order.id}, alreadyPushed=true, skipped=true, deliveredCount=${pushCheck.deliveredCount}, failedCount=${pushCheck.failedCount}, targetUserIds=[], fallbackAll=false, retryFallback=false`
            );
            return;
          }

          const pushOptions = {
            title: '❗ Объявлен аукцион!',
            body: bodyParts,
            tag: order.id,
            url: '/gardener',
            actions: [
              { action: 'claim', title: '⚡ Взять' },
              { action: 'view', title: '👁 Посмотреть' },
            ],
            orderId: order.id,
            role: 'GARDENER',
          };

          let result;
          let retryResult = null;
          let retryFallback = false;
          let missedUserIds = [];

          if (targetUserIds.length > 0) {
            result = await sendToUsers(targetUserIds, pushOptions, { includeUnlinked: true, notificationType: 'order' });

            // Вычисляем пользователей, которым не удалось успешно доставить ни одного пуша
            const successfulUserIds = new Set(result?.details?.filter((d) => d.success && d.userId)?.map((d) => d.userId) || []);
            missedUserIds = targetUserIds.filter((id) => !successfulUserIds.has(id));

            if (missedUserIds.length > 0) {
              retryFallback = true;
              retryResult = await sendToUsers(missedUserIds, pushOptions, { includeUnlinked: true, notificationType: 'order' });
            }
          } else {
            fallbackAll = true;
            result = await sendToRoles(['GARDENER'], pushOptions, { notificationType: 'order' });
          }

          const totalDelivered = (result?.deliveredCount ?? 0) + (retryResult?.deliveredCount ?? 0);
          const totalFailed = (result?.failedCount ?? 0) + (retryResult?.failedCount ?? 0);

          console.log(
            `[AuctionPush] orderId=${order.id}, targetUserIds=[${targetUserIds.join(', ')}], unlinkedIncluded=true, fallbackAll=${fallbackAll}, retryFallback=${retryFallback}, missedUserIds=[${missedUserIds.join(', ')}], deliveredCount=${totalDelivered}, failedCount=${totalFailed}`
          );
        } else {
          await sendToRoles(['ADMIN', 'LEADER'], {
            title: '🌿 Новый заказ',
            body: bodyParts,
            tag: order.id,
            url: '/admin',
            notificationType: 'order'
          });

          if (order.gardenerId) {
            const gUser = await prisma.user.findFirst({ where: { gardenerId: order.gardenerId } });
            if (gUser) {
              await sendToUser(gUser.id, {
                title: '🌿 Вам назначен заказ',
                body: bodyParts,
                tag: order.id,
                url: '/gardener',
                notificationType: 'order'
              });
            }
          }
        }
      } catch (err) {
        console.error('WebPush notification error on order creation:', err.message);
      }
    })();

    if (!leadAmoDealId) {
      let serviceName = '';
      if (serviceId) {
        const service = await prisma.service.findUnique({ where: { id: serviceId } });
        serviceName = service ? service.name : '';
      }

      let gardenerName = '';
      if (gardenerId) {
        const g = await prisma.gardener.findUnique({ where: { id: gardenerId } });
        gardenerName = g ? (g.name || '') : '';
      }

      const noteParts = [];
      if (description) noteParts.push(description);
      if (address) noteParts.push('Адрес: ' + address);
      if (serviceName) noteParts.push('Услуга: ' + serviceName);
      if (gardenerName) noteParts.push('Исполнитель: ' + gardenerName);
      noteParts.push('Дата визита: ' + orderDate.toISOString().split('T')[0]);
      noteParts.push('Смотреть в CRM садовников: ' + ADMIN_PANEL_URL);

      let serviceIdList = [];
      if (serviceId) serviceIdList.push(serviceId);
      if (serviceIds) {
        try {
          const parsed = typeof serviceIds === 'string' ? JSON.parse(serviceIds) : serviceIds;
          if (Array.isArray(parsed)) serviceIdList.push(...parsed.filter(Boolean));
          else if (typeof parsed === 'string' && parsed.trim()) serviceIdList.push(parsed.trim());
        } catch (e) {}
      }
      serviceIdList = [...new Set(serviceIdList.filter(Boolean))];
      let serviceNames = [];
      if (serviceIdList.length > 0) {
        const svcs = await prisma.service.findMany({ where: { id: { in: serviceIdList } }, select: { name: true } });
        serviceNames = svcs.map((s) => s.name).filter(Boolean);
      }

      const amoParams = {
        clientName: clientName,
        clientPhone: clientPhone,
        note: noteParts.join(' | '),
        workDescription: description || undefined,
        address: address || undefined,
        services: serviceName || undefined,
        serviceName: serviceName || undefined,
        serviceNames: serviceNames,
        executor: gardenerName || undefined,
        approxWhere: district || undefined,
        priceContract: priceContract || undefined,
        priceFact: priceFact || undefined,
      };

      try {
        const apiRes = await amoApi.createLeadWithContact(amoParams);
        if (apiRes && apiRes.leadId) {
          await prisma.order.update({
            where: { id: order.id },
            data: { amoDealId: String(apiRes.leadId) },
          });
          console.log(`✅ [POST /api/admin/orders] Создан лид v4 (${apiRes.leadId}) с контактом (${apiRes.contactId})`);
          try {
            if (serviceNames.length > 0) await amoApi.setLeadWorkTypes(apiRes.leadId, serviceNames, order.status || 'Новый заказ');
          } catch (e) { console.error('[external-amocrm] worktypes failed:', e.message); }
        }
      } catch (apiErr) {
        console.warn('⚠️ [POST /api/admin/orders] Ошибка API v4, применяю fallback через веб-форму:', apiErr.message);
        await forwardToAmo(amoParams);

        // Поиск созданной сделки в amoCRM и сохранение amoDealId в заказе (фолбэк)
        (async () => {
          try {
            if (!clientPhone) return;
            await new Promise(resolve => setTimeout(resolve, 8000));
            const phoneClean = String(clientPhone).replace(/\D/g, '');
            if (!phoneClean) return;

            const clientIdDb = await prisma.systemSetting.findUnique({ where: { key: 'AMO_CLIENT_ID' } });
            const clientSecretDb = await prisma.systemSetting.findUnique({ where: { key: 'AMO_CLIENT_SECRET' } });
            const refreshTokenDb = await prisma.systemSetting.findUnique({ where: { key: 'AMO_REFRESH_TOKEN' } });
            const subDb = await prisma.systemSetting.findUnique({ where: { key: 'AMO_SUBDOMAIN' } });

            const clientId = clientIdDb?.value || process.env.AMO_CLIENT_ID;
            const clientSecret = clientSecretDb?.value || process.env.AMO_CLIENT_SECRET;
            const refreshToken = refreshTokenDb?.value || process.env.AMO_REFRESH_TOKEN;
            const subdomain = subDb?.value || process.env.AMO_SUBDOMAIN || 'ivanbahtin03';

            if (!clientId || !clientSecret || !refreshToken) return;

            const tokenRes = await fetch(`https://${subdomain}.amocrm.ru/oauth2/access_token`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                client_id: clientId,
                client_secret: clientSecret,
                grant_type: 'refresh_token',
                refresh_token: refreshToken,
                redirect_uri: 'https://anemonagro.ru/api/amo/callback'
              })
            });

            const tokenData = await tokenRes.json().catch(() => ({}));
            if (tokenRes.ok && tokenData.access_token) {
              let searchRes = await fetch(`https://${subdomain}.amocrm.ru/api/v4/leads?query=${encodeURIComponent(phoneClean)}&order[created_at]=desc`, {
                method: 'GET',
                headers: {
                  'Authorization': `Bearer ${tokenData.access_token}`,
                  'Content-Type': 'application/json',
                },
              });
              let searchData = await searchRes.json().catch(() => null);
              let leads = searchRes.ok && searchData ? (searchData?._embedded?.leads || []) : [];

              let foundLeadId = null;
              if (leads.length > 0) {
                foundLeadId = String(leads[0].id);
              } else {
                let unsortedRes = await fetch(`https://${subdomain}.amocrm.ru/api/v4/leads/unsorted`, {
                  method: 'GET',
                  headers: {
                    'Authorization': `Bearer ${tokenData.access_token}`,
                    'Content-Type': 'application/json',
                  },
                });
                let unsortedData = await unsortedRes.json().catch(() => null);
                const unsortedList = unsortedRes.ok && unsortedData ? (unsortedData?._embedded?.unsorted || []) : [];
                const matched = unsortedList.find(u => JSON.stringify(u).includes(phoneClean));
                if (matched) {
                  const leadUid = matched._embedded?.leads?.[0]?.id || matched.lead_id || matched.id;
                  if (leadUid) foundLeadId = String(leadUid);
                }
              }

              if (foundLeadId) {
                await prisma.order.update({
                  where: { id: order.id },
                  data: { amoDealId: foundLeadId }
                });
                console.log(`✅ amoDealId (${foundLeadId}) сохранен для заказа ${order.id}`);
              }
            }
          } catch (err) {
            console.error('[external-amocrm] Background amoDealId search error:', err.message);
          }
        })();
      }
    }

    // Уведомление садовника во ВКонтакте (fire-and-forget)
    (async () => {
      try {
        const siteUrl = getSiteUrl();
        if (order.status === 'Аукцион') {
          let serviceName = '';
          if (order.serviceId) {
            const svc = await prisma.service.findUnique({ where: { id: order.serviceId } });
            if (svc) serviceName = svc.name;
          }
          await notifyAuction({
            date: order.date,
            district: order.district,
            serviceName,
            serviceId: order.serviceId,
            description: order.description
          }, prisma);
        } else if (order.gardenerId && process.env.VK_GROUP_TOKEN) {
          const g = await prisma.gardener.findUnique({ where: { id: order.gardenerId } });
          if (g && g.vkId) {
            const dateFormatted = order.date ? new Date(order.date).toISOString().split('T')[0] : '';
            const text = `🌿 Новый заказ на ${dateFormatted}.\nКлиент: ${order.clientName || 'Не указано'}\nАдрес: ${order.address || 'Не указан'}\nЧто делать: ${order.description || 'Не указано'}\n${siteUrl}/gardener`;
            await sendVkMessage(g.vkId, text);
          }
        }
      } catch (err) {
        console.error(`VK notify failed for order ${order.id}:`, err.message);
      }
    })();

    // Автоматический дубль для напарника
    if (gardenerId && !body._isDuplicate) {
      const g = await prisma.gardener.findUnique({ where: { id: gardenerId } });
      if (g && g.partnerId) {
        const partner = await prisma.gardener.findUnique({ where: { id: g.partnerId } });
        if (partner) {
          try {
            const partnerOrder = await prisma.order.create({
              data: {
                date: orderDate,
                dayOfWeek,
                clientName,
                address,
                district: district || null,
                clientPhone,
                description: `${description || ''} (Дубль/Напарник: ${g.name})`.trim(),
                priceContract: parseFloat(priceContract) || 0,
                priceFact: parseFloat(priceFact) || 0,
                employeeSalary: sal,
                companyShare: share,
                status: status || 'Новый заказ',
                comment,
                refusalReason: refusalReason || null,
                gardenerId: partner.id,
                serviceId: serviceId || null,
                serviceIds: serviceIds ? JSON.stringify(serviceIds) : null,
                isCash: typeof isCash === 'boolean' ? isCash : true,
                linkedOrderId: order.id,
              },
            });

            await prisma.order.update({
              where: { id: order.id },
              data: { linkedOrderId: partnerOrder.id },
            });

            const partnerUser = await prisma.user.findFirst({ where: { gardenerId: partner.id } });
            if (partnerUser && status !== 'Аукцион' && order.status !== 'Аукцион') {
              const dateStr = partnerOrder.date ? new Date(partnerOrder.date).toISOString().split('T')[0] : '';
              const pBodyParts = [
                `Адрес: ${partnerOrder.address || 'Не указан'}`,
                `Дата: ${dateStr}`,
              ].filter(Boolean).join(', ');

              sendToUser(partnerUser.id, {
                title: '🌿 Вам назначен заказ',
                body: pBodyParts,
                tag: partnerOrder.id,
                url: '/gardener',
                notificationType: 'order'
              }).catch((err) => console.error('Partner push notification error:', err));
            }
          } catch (err) {
            console.error('Partner duplicate creation error:', err);
          }
        }
      }
    }

    const resBody = { order };
    if (idempotencyKey) await setCachedIdempotencyResponse(idempotencyKey, 200, resBody);
    return NextResponse.json(resBody);
  } catch (e) {
    return NextResponse.json({ error: 'Не удалось создать заказ' }, { status: 400 });
  }
}

export async function PUT(req) {
  const auth = await checkAdmin(req);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const idempotencyKey = getIdempotencyKey(req);
  if (idempotencyKey) {
    const cached = await getCachedIdempotencyResponse(idempotencyKey);
    if (cached) return NextResponse.json(cached.body, { status: cached.status });
  }

  const body = await req.json();
  console.log('========== НАЧАЛО ОБРАБОТКИ ЗАКАЗА ==========');
  console.log('1. Метод: PUT');
  console.log('2. Тело запроса:', JSON.stringify(body, null, 2));

  const { id, ...updateData } = body;

  if (id && String(id).startsWith('tmp_')) {
    return NextResponse.json({ error: 'Cannot update temporary offline object directly, resolve real ID first' }, { status: 400 });
  }

  console.log('3. Ищу заказ в базе...');
  const existing = await prisma.order.findUnique({ where: { id }, include: { service: true } });
  console.log('4. Найденный заказ:', JSON.stringify(existing, null, 2));
  console.log('5. amoDealId из базы:', existing?.amoDealId);
  console.log('6. serviceName:', existing?.service?.name);

  const weekdayNames = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

  const prevKey = toDateKey(existing?.date);
  const nextKey = updateData.date !== undefined && updateData.date !== null && updateData.date !== ''
    ? toDateKey(updateData.date)
    : prevKey;
  const nextGardenerId = (updateData.gardenerId !== undefined && updateData.gardenerId !== '' && updateData.gardenerId !== existing?.gardenerId)
    ? updateData.gardenerId
    : existing?.gardenerId;

  const isMoveToOtherDay = !!prevKey && !!nextKey && prevKey !== nextKey;
  const isReassign = !!updateData.gardenerId && updateData.gardenerId !== existing?.gardenerId;

  if ((isMoveToOtherDay || isReassign) && nextKey && nextGardenerId) {
    const blocked = await getStopBlock(nextGardenerId, nextKey);
    if (blocked) {
      return NextResponse.json({ error: 'На этот день для данного мастера установлена блокировка ("СТОП"). Перенос заказа на этот день невозможен.' }, { status: 400 });
    }
  }

  if (updateData.date) {
    updateData.date = new Date(updateData.date);
    const days = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
    updateData.dayOfWeek = days[updateData.date.getDay()];

    updateData.transferRequestedDate = null;
    // При изменении даты перенесенного/находящегося в переносе заказа, обновляем его на "Новый заказ"
    if (existing && (existing.status === 'Перенос' || existing.status === 'Перенесен')) {
      updateData.status = updateData.status || 'Новый заказ';
      updateData.refusalReason = null;
    }
    if (existing && existing.date && toDateKey(existing.date) !== toDateKey(updateData.date)) {
       if (existing.status !== 'Выполнен' && existing.status !== 'Отменен' && existing.status !== 'Отказ') {
          updateData.status = 'Новый заказ';
       }
    }
  }

  // Логика смены мастера
  if (updateData.gardenerId && existing && existing.gardenerId !== updateData.gardenerId) {
     if (existing.status === 'Отказ' || existing.status === 'Перенос' || existing.status === 'Перенесен') {
        updateData.status = updateData.status || 'Новый заказ';
        updateData.refusalReason = null;
        updateData.transferRequestedDate = null;
     } else if (existing.status !== 'Отменен' && existing.status !== 'Перенос на весну') {
        updateData.status = updateData.status || 'Новый заказ';
     }
  }
  
  // Обработка статуса "Перенос на весну" - просто уводим в отказ без смены мастера
  if (updateData.status === 'Перенос на весну' && existing) {
     updateData.refusalReason = updateData.refusalReason || 'Перенос на весну';
    updateData.status = 'Отказ';
    // Не меняем gardenerId: это отказ диспетчеру без назначения нового мастера.
  }

  if (updateData.serviceId === '') updateData.serviceId = null;
  if (updateData.district === '') updateData.district = null;
  delete updateData.fromLead;
  delete updateData._isDuplicateSync;
  delete updateData._isDuplicate;

  if (updateData.date && existing && existing.amoDealId && toDateKey(existing.date) !== toDateKey(updateData.date)) {
    try {
      const svcId = updateData.serviceId !== undefined ? updateData.serviceId : existing.serviceId;
      const svc = svcId ? await prisma.service.findUnique({ where: { id: svcId } }) : null;
      const serviceName = svc ? svc.name : '';

      await amoApi.addNoteToLead(existing.amoDealId, `Заказ перенесён диспетчером на ${toDateKey(updateData.date)}`);
      await amoApi.updateLeadStage(existing.amoDealId, serviceName, 'refusal');
    } catch (e) {
      console.error('[external-amocrm] Failed to handle amo transfer for date change:', e.message);
    }
  }

  if (updateData.serviceIds !== undefined) {
    if (Array.isArray(updateData.serviceIds)) updateData.serviceIds = JSON.stringify(updateData.serviceIds);
    else if (typeof updateData.serviceIds === 'string' && updateData.serviceIds.trim() === '') updateData.serviceIds = null;
  }

  if (updateData.orderMedia !== undefined) {
    if (Array.isArray(updateData.orderMedia)) updateData.orderMedia = JSON.stringify(updateData.orderMedia);
    else if (typeof updateData.orderMedia === 'string' && updateData.orderMedia.trim() === '') updateData.orderMedia = null;
  }

  if (updateData.isCash !== undefined) updateData.isCash = Boolean(updateData.isCash);

  ['priceContract', 'priceFact', 'employeeSalary', 'companyShare'].forEach((key) => {
    if (updateData[key] !== undefined) updateData[key] = parseFloat(updateData[key]) || 0;
  });

  const targetGardenerId = updateData.gardenerId !== undefined ? updateData.gardenerId : existing?.gardenerId;
  const targetPriceFact = updateData.priceFact !== undefined ? parseFloat(updateData.priceFact) || 0 : existing?.priceFact || 0;
  const targetPriceContract = updateData.priceContract !== undefined ? parseFloat(updateData.priceContract) || 0 : existing?.priceContract || 0;
  const price = targetPriceFact > 0 ? targetPriceFact : targetPriceContract;

  const hasManualSal = updateData.employeeSalary !== undefined && parseFloat(updateData.employeeSalary) > 0;
  const hasManualShare = updateData.companyShare !== undefined && parseFloat(updateData.companyShare) > 0;

  if ((!hasManualSal || !hasManualShare) && targetGardenerId && price > 0) {
    try {
      const g = await prisma.gardener.findUnique({ where: { id: targetGardenerId } });
      if (g) {
        const split = calculateOrderSplit(price, g.writeoffPercent);
        if (!hasManualSal) updateData.employeeSalary = split.employeeSalary;
        if (!hasManualShare) updateData.companyShare = split.companyShare;
      }
    } catch (e) {
      console.error('Failed calculating order split in PUT /api/admin/orders:', e);
    }
  }

  try {
    const order = await prisma.order.update({
      where: { id },
      data: updateData,
      include: { service: true }
    });

    if (updateData.status && updateData.status !== 'Аукцион' && existing && existing.status !== updateData.status) {
      (async () => {
        try {
          let serviceName = order.service?.name || '';
          if (!serviceName && order.serviceId) {
            const svc = await prisma.service.findUnique({ where: { id: order.serviceId } });
            if (svc) serviceName = svc.name;
          }
          const dateStr = order.date ? new Date(order.date).toISOString().split('T')[0] : '';
          const bodyParts = [
            `Статус: ${order.status}`,
            serviceName ? `Услуга: ${serviceName}` : null,
            `Дата: ${dateStr}`,
            order.district ? `Район: ${order.district}` : null,
            order.address ? `Объект: ${order.address}` : null,
          ].filter(Boolean).join(', ');

          await sendToRoles(['ADMIN', 'LEADER'], {
            title: '🌿 Заявка обновлена',
            body: bodyParts,
            tag: order.id,
            url: '/admin',
            notificationType: 'order'
          });
        } catch (err) {
          console.error('WebPush notification error on order status update:', err.message);
        }
      })();
    }

    // AmoCRM status sync
    try {
      let amoLeadId = order.amoDealId || existing?.amoDealId;

      // If no amoDealId, try to find the deal by clientPhone
      if (!amoLeadId && order.clientPhone) {
        try {
          const phoneClean = String(order.clientPhone).replace(/\D/g, '');
          if (phoneClean) {
            const searchRes = await amoApi.apiRequest(`/api/v4/leads?query=${encodeURIComponent(phoneClean)}&order[created_at]=desc`);
            const leads = searchRes?._embedded?.leads || [];
            if (leads.length > 0) {
              amoLeadId = String(leads[0].id);
              // Save the found amoDealId to the order
              await prisma.order.update({
                where: { id: order.id },
                data: { amoDealId: amoLeadId }
              });
              console.log(`✅ Found and saved amoDealId (${amoLeadId}) for order ${order.id} by phone`);
            }
          }
        } catch (searchErr) {
          console.error(`[external-amocrm] Failed to find deal by phone for order ${order.id}:`, searchErr.message);
        }
      }

      // F9: обновить поля контакта при изменении clientPhone/address/district
      try {
        const changed = updateData.clientPhone !== undefined || updateData.address !== undefined || updateData.district !== undefined;
        if (changed && amoLeadId) {
          const leadRes = await amoApi.apiRequest(`/api/v4/leads/${amoLeadId}?with=contacts`);
          const contactId = leadRes?._embedded?.contacts?.[0]?.id;
          if (contactId) {
            await amoApi.setContactClientFields(contactId, {
              phone: order.clientPhone || existing?.clientPhone,
              address: order.address || existing?.address,
              district: order.district || existing?.district,
            });
          }
        }
      } catch (e) {
        console.error('[external-amocrm] setContactClientFields failed:', e.message);
      }
      if (amoLeadId && updateData.status && existing && existing.status !== updateData.status) {
        let action = null;
        if (updateData.status === 'Отказ' || updateData.status === 'Отменен') action = 'refusal';
        else if (updateData.status === 'Выполнен' || updateData.status === 'Выполнено') action = 'complete';
        else if (updateData.status === 'Новый заказ') action = 'reset';

        try {
          await amoApi.addNoteToLead(amoLeadId, `Статус заказа в CRM изменен: "${existing.status}" ➔ "${updateData.status}"`);
        } catch (e) {
          console.error('[external-amocrm] Failed adding status note to amo:', e.message);
        }

        if (action) {
           const svc = order.serviceId ? await prisma.service.findUnique({ where: { id: order.serviceId } }) : null;
           const serviceName = svc ? svc.name : existing?.service?.name || '';
           try {
             await amoApi.updateLeadStage(amoLeadId, serviceName, action);
             console.log(`✅ AmoCRM lead stage updated for order ${order.id}: ${action}`);
             if (action === 'refusal') {
               const reason = updateData.refusalReason || order.refusalReason || '';
               if (reason) await amoApi.addNoteToLead(amoLeadId, 'Отказ: ' + reason);
             }
             if (action === 'complete') {
               // executor
               try {
                 const gId = order.gardenerId || existing?.gardenerId;
                 if (gId) {
                   const g = await prisma.gardener.findUnique({ where: { id: gId } });
                    if (g && g.name) await amoApi.setLeadExecutor(amoLeadId, g.name, updateData.status);
                 }
               } catch (e) { console.error('[external-amocrm] executor failed:', e.message); }
               // photo note
               try {
                 const parse = (v) => { try { return Array.isArray(v) ? v : (typeof v === 'string' ? JSON.parse(v) : []); } catch { return []; } };
                 const before = parse(order.photoBefore); const after = parse(order.photoAfter); const act = parse(order.photoAct);
                 const base = 'https://anemonagro.ru';
                 const bu = before.filter(Boolean).map(p => base + p);
                 const au = after.filter(Boolean).map(p => base + p);
                 const uu = act.filter(Boolean).map(p => base + p);
                 const groups = [];
                 if (bu.length) groups.push('До: ' + bu.join(', '));
                 if (au.length) groups.push('После: ' + au.join(', '));
                 if (uu.length) groups.push('Акт: ' + uu.join(', '));
                 if (groups.length) await amoApi.addNoteToLead(amoLeadId, 'Фотоотчёт и акт: ' + groups.join(' | '));
               } catch (e) { console.error('[external-amocrm] photo note failed:', e.message); }
               // task reminder
               try {
                  const leadRes = await amoApi.apiRequest(`/api/v4/leads/${amoLeadId}`);
                  const responsibleUserId = leadRes?.responsible_user_id;
                  const tasksRes = await amoApi.apiRequest(`/api/v4/tasks?filter[entity_id]=${amoLeadId}&filter[entity_type]=leads&limit=50`);
                  const existingTasks = tasksRes?._embedded?.tasks || [];
                  const hasReminder = existingTasks.some(t => String(t.text || '').startsWith('Связаться с клиентом через год'));
                  if (!hasReminder) {
                    await amoApi.apiRequest('/api/v4/tasks', { method: 'POST', body: JSON.stringify([{ task_type_id: 1, text: 'Связаться с клиентом через год: повторная обрезка/обслуживание', complete_till: Math.floor((Date.now() + 365*24*60*60*1000)/1000), entity_id: Number(amoLeadId), entity_type: 'leads', responsible_user_id: responsibleUserId }]) });
                  }
               } catch (e) { console.error('[external-amocrm] task failed:', e.message); }
             }
           } catch (e) {
             console.error(`[external-amocrm] AmoCRM status update failed for order ${order.id}:`, e.message);
           }
         }
       }

      if (amoLeadId) {
        const finalStatus = updateData.status || existing.status;
        const price = finalStatus === 'Выполнен' ? Number(targetPriceFact || targetPriceContract || 0) : Number(targetPriceContract || 0);
        try {
          await amoApi.apiRequest('/api/v4/leads', { method: 'PATCH', body: JSON.stringify([{ id: Number(amoLeadId), price }]) });
          console.log('[external-amocrm] price', amoLeadId, price, finalStatus);
        } catch (e) { console.error('[external-amocrm] price patch failed:', e.message); }

        try {
          let wIdList = [];
          if (order.serviceId) wIdList.push(order.serviceId);
          if (order.serviceIds) {
            try {
              const parsed = typeof order.serviceIds === 'string' ? JSON.parse(order.serviceIds) : order.serviceIds;
              if (Array.isArray(parsed)) wIdList.push(...parsed.filter(Boolean));
            } catch (e) {}
          }
          wIdList = [...new Set(wIdList.filter(Boolean))];
          if (wIdList.length > 0) {
            const wSvcs = await prisma.service.findMany({ where: { id: { in: wIdList } }, select: { name: true } });
            const wNames = wSvcs.map((s) => s.name).filter(Boolean);
            if (wNames.length > 0) await amoApi.setLeadWorkTypes(amoLeadId, wNames, finalStatus);
          }
        } catch (e) { console.error('[external-amocrm] worktypes failed:', e.message); }
      }

      if (amoLeadId && updateData.gardenerId !== undefined && updateData.gardenerId !== existing?.gardenerId) {
        try {
          const g = await prisma.gardener.findUnique({ where: { id: updateData.gardenerId } });
          if (g && g.name) await amoApi.setLeadExecutor(amoLeadId, g.name, updateData.status);
        } catch (e) { console.error('[external-amocrm] executor failed:', e.message); }
      }

      if (false && updateData.status === 'Отменен' && amoLeadId) { // отключено: теперь обрабатывается action='refusal' выше
        const s = (order.service?.name || '').toLowerCase();
        const isObrezka = s.includes('обрез') || s.includes('выкорч');
        const isService = s.includes('сервис') || s.includes('консервац') || s.includes('стрижк');
        try {
          await amoApi.updateLeadStage(amoLeadId, order.service?.name, 'refusal');
          if (!isObrezka && !isService) {
            const reason = updateData.refusalReason || 'Не указана';
            await amoApi.addNoteToLead(amoLeadId, `Отказ: ${reason}`);
          }
        } catch (e) {
          console.error(`[external-amocrm] AmoCRM status update failed for order ${order.id}:`, e.message);
        }
      }
    } catch (e) {
      console.error('[external-amocrm] Failed updating amo lead stage on admin PUT:', e.message);
    }

    // Синхронизация связанного заказа-дубля напарника
    if (!body._isDuplicateSync) {
      const linkedId = order.linkedOrderId || existing?.linkedOrderId;
      if (linkedId) {
        const partnerUpdate = {};
        if (updateData.date) partnerUpdate.date = updateData.date;
        if (updateData.status) partnerUpdate.status = updateData.status;
        if (updateData.refusalReason) partnerUpdate.refusalReason = updateData.refusalReason;

        await prisma.order.update({
          where: { id: linkedId },
          data: partnerUpdate
        }).catch(err => console.error('Failed to sync partner order update:', err));
      } else if (updateData.gardenerId && updateData.gardenerId !== existing?.gardenerId) {
        const newGardener = await prisma.gardener.findUnique({ where: { id: updateData.gardenerId } });
        if (newGardener && newGardener.partnerId) {
          const partner = await prisma.gardener.findUnique({ where: { id: newGardener.partnerId } });
          if (partner) {
            try {
              const partnerOrder = await prisma.order.create({
                data: {
                  date: order.date,
                  dayOfWeek: order.dayOfWeek,
                  clientName: order.clientName,
                  address: order.address,
                  district: order.district,
                  clientPhone: order.clientPhone,
                  description: `${order.description || ''} (Дубль/Напарник: ${newGardener.name})`.trim(),
                  priceContract: order.priceContract,
                  priceFact: order.priceFact,
                  employeeSalary: order.employeeSalary,
                  companyShare: order.companyShare,
                  status: order.status,
                  comment: order.comment,
                  gardenerId: partner.id,
                  serviceId: order.serviceId,
                  serviceIds: order.serviceIds,
                  isCash: order.isCash,
                  linkedOrderId: order.id
                }
              });
              await prisma.order.update({
                where: { id: order.id },
                data: { linkedOrderId: partnerOrder.id }
              });

              const partnerUser = await prisma.user.findFirst({ where: { gardenerId: partner.id } });
              if (partnerUser) {
                sendToUser(partnerUser.id, {
                  title: '🌿 Вам назначен заказ',
                  body: `Дата: ${order.date ? new Date(order.date).toISOString().split('T')[0] : ''}, Адрес: ${order.address || 'Не указан'}`,
                  tag: partnerOrder.id,
                  url: '/gardener',
                  notificationType: 'order'
                }).catch(err => console.error('Partner push error on gardener change:', err));
              }
            } catch (err) {
              console.error('Failed to create partner order on gardener change:', err);
            }
          }
        }
      }
    }

    console.log('========== КОНЕЦ ОБРАБОТКИ ЗАКАЗА ==========');

    // Уведомление садовника (VK и Web Push) (fire-and-forget)
    (async () => {
      try {
        const siteUrl = getSiteUrl();
        const dateFormatted = order.date ? new Date(order.date).toISOString().split('T')[0] : '';

        // 1. Аукцион
        if (order.status === 'Аукцион' && existing.status !== 'Аукцион') {
          const pushCheck = await checkAuctionAlreadyPushed(order.id);

          let serviceName = '';
          if (order.serviceId) {
            const svc = await prisma.service.findUnique({ where: { id: order.serviceId } });
            if (svc) serviceName = svc.name;
          }
          await notifyAuction({
            date: order.date,
            district: order.district,
            serviceName,
            serviceId: order.serviceId,
            description: order.description
          }, prisma);

          const auctionBody = [
            `Дата: ${dateFormatted}`,
            order.district ? `Район: ${order.district}` : null,
            serviceName ? `Услуга: ${serviceName}` : null,
          ].filter(Boolean).join(', ');

          let targetServiceIds = [];
          if (order.serviceIds) {
            try {
              const parsed = typeof order.serviceIds === 'string' ? JSON.parse(order.serviceIds) : order.serviceIds;
              if (Array.isArray(parsed)) targetServiceIds = parsed.filter(Boolean);
            } catch (e) {
              if (typeof order.serviceIds === 'string' && order.serviceIds.trim()) targetServiceIds = [order.serviceIds.trim()];
            }
          }
          if (order.serviceId && !targetServiceIds.includes(order.serviceId)) {
            targetServiceIds.push(order.serviceId);
          }

          let targetUserIds = [];
          let fallbackAll = false;
          if (targetServiceIds.length > 0) {
            try {
              const matchingUsers = await prisma.user.findMany({
                where: {
                  role: 'GARDENER',
                  OR: [
                    { gardener: { services: { some: { id: { in: targetServiceIds } } } } },
                    { gardener: { services: { none: {} } } },
                    { gardener: null },
                  ],
                },
                select: { id: true },
              });
              targetUserIds = Array.from(new Set(matchingUsers.map((u) => u.id)));
            } catch (queryErr) {
              console.error('[AuctionPush] Error querying matching gardener users:', queryErr.message);
            }
          }

          // Добавляем напарника садовника в targetUserIds, чтобы не было отдельной рассылки с тем же tag=order.id
          const partnerGardenerId = order.gardenerId || existing.gardenerId;
          if (partnerGardenerId) {
            try {
              const g = await prisma.gardener.findUnique({ where: { id: partnerGardenerId } });
              if (g && g.partnerId) {
                const pUser = await prisma.user.findFirst({ where: { gardenerId: g.partnerId } });
                if (pUser && !targetUserIds.includes(pUser.id)) {
                  targetUserIds.push(pUser.id);
                }
              }
            } catch (pErr) {}
          }

          // Исключаем садовников, которые уже успешно получили этот пуш за последние 10 минут
          if (pushCheck.alreadyPushedUserIds && pushCheck.alreadyPushedUserIds.size > 0) {
            targetUserIds = targetUserIds.filter((uid) => !pushCheck.alreadyPushedUserIds.has(uid));
          }

          if (pushCheck.alreadyPushed && targetUserIds.length === 0 && targetServiceIds.length > 0) {
            console.log(
              `[AuctionPush] orderId=${order.id}, alreadyPushed=true, skipped=true, deliveredCount=${pushCheck.deliveredCount}, failedCount=${pushCheck.failedCount}, targetUserIds=[], fallbackAll=false, retryFallback=false`
            );
            return;
          }

          const pushOptions = {
            title: '❗ Объявлен аукцион!',
            body: auctionBody,
            tag: order.id,
            url: '/gardener',
            actions: [
              { action: 'claim', title: '⚡ Взять' },
              { action: 'view', title: '👁 Посмотреть' },
            ],
            orderId: order.id,
            role: 'GARDENER',
          };

          let result;
          let retryResult = null;
          let retryFallback = false;
          let missedUserIds = [];

          if (targetUserIds.length > 0) {
            result = await sendToUsers(targetUserIds, pushOptions, { includeUnlinked: true, notificationType: 'order' });

            // Вычисляем пользователей, которым не удалось успешно доставить ни одного пуша
            const successfulUserIds = new Set(result?.details?.filter((d) => d.success && d.userId)?.map((d) => d.userId) || []);
            missedUserIds = targetUserIds.filter((id) => !successfulUserIds.has(id));

            if (missedUserIds.length > 0) {
              retryFallback = true;
              retryResult = await sendToUsers(missedUserIds, pushOptions, { includeUnlinked: true, notificationType: 'order' });
            }
          } else {
            fallbackAll = true;
            result = await sendToRoles(['GARDENER'], pushOptions, { notificationType: 'order' });
          }

          const totalDelivered = (result?.deliveredCount ?? 0) + (retryResult?.deliveredCount ?? 0);
          const totalFailed = (result?.failedCount ?? 0) + (retryResult?.failedCount ?? 0);

          console.log(
            `[AuctionPush] orderId=${order.id}, targetUserIds=[${targetUserIds.join(', ')}], unlinkedIncluded=true, fallbackAll=${fallbackAll}, retryFallback=${retryFallback}, missedUserIds=[${missedUserIds.join(', ')}], deliveredCount=${totalDelivered}, failedCount=${totalFailed}`
          );
          return;
        }

        // 2. Отмена заказа
        if (updateData.status === 'Отменен' && existing && existing.status !== 'Отменен') {
          const gId = order.gardenerId || existing.gardenerId;
          if (gId) {
            const g = await prisma.gardener.findUnique({ where: { id: gId } });
            if (g && g.vkId && process.env.VK_GROUP_TOKEN) {
              const text = `❌ Заказ на ${dateFormatted} отменен.\nКлиент: ${order.clientName || 'Не указано'}\nАдрес: ${order.address || 'Не указан'}\n${siteUrl}/gardener`;
              await sendVkMessage(g.vkId, text);
            }

            const gUser = await prisma.user.findFirst({ where: { gardenerId: gId } });
            if (gUser) {
              await sendToUser(gUser.id, {
                title: '❌ Заказ отменен',
                body: `Заказ на ${dateFormatted} отменен. Адрес: ${order.address || 'Не указан'}`,
                tag: order.id,
                url: '/gardener',
                notificationType: 'order'
              });
            }
          }
          return;
        }

        // 3. Перенос заказа (смена даты)
        const isDateChanged = updateData.date && existing && existing.date && toDateKey(existing.date) !== toDateKey(updateData.date);
        if (isDateChanged && order.gardenerId) {
          const g = await prisma.gardener.findUnique({ where: { id: order.gardenerId } });
          const newDateFormatted = new Date(order.date).toISOString().split('T')[0];
          if (g && g.vkId && process.env.VK_GROUP_TOKEN) {
            const text = `🗓 Заказ перенесен на новую дату: ${newDateFormatted}.\nКлиент: ${order.clientName || 'Не указано'}\nАдрес: ${order.address || 'Не указан'}\nЧто делать: ${order.description || 'Не указано'}\n${siteUrl}/gardener`;
            await sendVkMessage(g.vkId, text);
          }

          const gUser = await prisma.user.findFirst({ where: { gardenerId: order.gardenerId } });
          if (gUser) {
            await sendToUser(gUser.id, {
              title: '🗓 Заказ перенесен',
              body: `Заказ перенесен на новую дату: ${newDateFormatted}. Адрес: ${order.address || 'Не указан'}`,
              tag: order.id,
              url: '/gardener',
              notificationType: 'order'
            });
          }
        }

        // 4. Смена/назначение садовника (новый заказ для садовника)
        const isGardenerChanged = updateData.gardenerId && existing && existing.gardenerId !== updateData.gardenerId;
        if (isGardenerChanged && order.status !== 'Аукцион') {
          if (order.gardenerId) {
            const g = await prisma.gardener.findUnique({ where: { id: order.gardenerId } });
            if (g && g.vkId && process.env.VK_GROUP_TOKEN) {
              const text = `🌿 Новый заказ на ${dateFormatted}.\nКлиент: ${order.clientName || 'Не указано'}\nАдрес: ${order.address || 'Не указан'}\nЧто делать: ${order.description || 'Не указано'}\n${siteUrl}/gardener`;
              await sendVkMessage(g.vkId, text);
            }

            const newGUser = await prisma.user.findFirst({ where: { gardenerId: order.gardenerId } });
            if (newGUser) {
              await sendToUser(newGUser.id, {
                title: '🌿 Вам назначен заказ',
                body: `Дата: ${dateFormatted}, Адрес: ${order.address || 'Не указан'}`,
                tag: order.id,
                url: '/gardener',
                notificationType: 'order'
              });
            }
          }

          if (existing.gardenerId) {
            const oldGUser = await prisma.user.findFirst({ where: { gardenerId: existing.gardenerId } });
            if (oldGUser) {
              await sendToUser(oldGUser.id, {
                title: 'Заказ перенесён на другого садовника',
                body: `Заказ по адресу (${order.address || 'Не указан'}) передан другому мастеру`,
                tag: order.id,
                url: '/gardener',
                notificationType: 'order'
              });
            }
          }
        }
      } catch (err) {
        console.error(`Notify failed for order ${order.id}:`, err.message);
      }
    })();

    const resBody = { order };
    if (idempotencyKey) await setCachedIdempotencyResponse(idempotencyKey, 200, resBody);
    return NextResponse.json(resBody);
  } catch (e) {
    console.log('========== КОНЕЦ ОБРАБОТКИ ЗАКАЗА (ОШИБКА) ==========');
    return NextResponse.json({ error: 'Не удалось обновить заказ' }, { status: 400 });
  }
}

export async function DELETE(req) {
  console.log('🗑️ [DELETE] Запрос на удаление получен, URL:', req.url);

  const auth = await checkAdmin(req);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const idempotencyKey = getIdempotencyKey(req);
  if (idempotencyKey) {
    const cached = await getCachedIdempotencyResponse(idempotencyKey);
    if (cached) return NextResponse.json(cached.body, { status: cached.status });
  }

  const payload = auth.payload;

  try {
    const { searchParams } = new URL(req.url);
    let id = searchParams.get('id');

    if (!id) {
      try {
        const body = await req.json();
        id = body.id;
      } catch (e) {
        // body might be empty
      }
    }

    console.log('🗑️ [DELETE] ID заказа для удаления:', id);

    if (!id) {
      return NextResponse.json({ error: 'Order ID is required' }, { status: 400 });
    }

    if (String(id).startsWith('tmp_')) {
      return NextResponse.json({ error: 'Cannot delete temporary offline object on server directly' }, { status: 400 });
    }

    const order = await prisma.order.findUnique({
      where: { id }
    });

    console.log('🗑️ [DELETE] Заказ найден:', order ? 'Да' : 'Нет', '| amoDealId:', order?.amoDealId);

    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    if (order.amoDealId) {
      console.log('🗑️ [DELETE] Отправляю DELETE в amoCRM для сделки:', order.amoDealId);
      try {
        await amoApi.apiRequest('/api/v4/leads', {
          method: 'DELETE',
          body: JSON.stringify([{ id: Number(order.amoDealId) }])
        });
        console.log('✅ [DELETE] Успешно удалено из amoCRM');
      } catch (err) {
        console.error('❌ [external-amocrm][DELETE] Ошибка при удалении из amoCRM:', err.message, err.body || err);
      }
    } else {
      console.log('⚠️ [DELETE] amoDealId не указан, пропускаем удаление из amoCRM');
    }

    if (order.linkedOrderId) {
      console.log('🗑️ [DELETE] Удаляю связанный дубль напарника:', order.linkedOrderId);
      await prisma.order.delete({
        where: { id: order.linkedOrderId }
      }).catch(err => console.error('Failed to delete linked partner order:', err.message));
    }

    console.log('🗑️ [DELETE] Удаляю запись из Prisma...');
    await prisma.order.delete({
      where: { id }
    });

    console.log(`✅ [DELETE] Заказ ${id} удален из базы`);

    const resBody = { success: true };
    if (idempotencyKey) await setCachedIdempotencyResponse(idempotencyKey, 200, resBody);
    return NextResponse.json(resBody);
  } catch (error) {
    console.error('❌ [DELETE] Ошибка удаления заказа:', error);
    return NextResponse.json({ error: 'Failed to delete order' }, { status: 500 });
  }
}
