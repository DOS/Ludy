// SPDX-License-Identifier: AGPL-3.0-only
// Curated SME marketing starter templates (#8768, #11195: Decree 91/2020-compliant for Vietnam and Global Mode ready).
// Every starter uses only typed EmailBlock[] entries and valid campaign merge fields,
// passing lintEmailContent with zero errors or warnings.
import {
  EMAIL_CAMPAIGN_MERGE_FIELDS,
  EMAIL_STARTER_TEMPLATE_IDS,
  type EmailBlock,
  type EmailStarterTemplate,
  type EmailStarterTemplateCategory,
  type EmailStarterTemplateId,
  type EmailTemplateLocale,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { normalizeCampaignSubject, stripQcPrefix } from './campaigns.ts';
import { defaultQcLabelForPack, resolveEmailDefaultPublicUrl } from './locale.ts';

const STARTER_DEFAULT_URL_TOKEN = '__LUDY_DEFAULT_PUBLIC_URL__';

interface LocalizedStarterCopy {
  name: string;
  description: string;
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
}

interface StarterDefinition {
  category: EmailStarterTemplateCategory;
  vi: LocalizedStarterCopy;
  en: LocalizedStarterCopy;
}

const STARTER_DEFINITIONS: Record<EmailStarterTemplateId, StarterDefinition> = {
  product_launch: {
    category: 'launch',
    vi: {
      name: 'Ra mắt sản phẩm mới',
      description: 'Giới thiệu sản phẩm hoặc phiên bản mới kèm điểm nổi bật và nút xem chi tiết.',
      subject: '[QC] Ra mắt sản phẩm mới từ {{org_name}} dành cho {{recipient_name}}',
      preheader: 'Khám phá giải pháp mới giúp tiết kiệm thời gian mỗi ngày cùng {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Chào đón sản phẩm mới từ {{org_name}}' },
        {
          type: 'text',
          text: 'Xin chào {{recipient_name}},\n\nSau thời gian hoàn thiện cùng góp ý từ khách hàng, {{org_name}} chính thức giới thiệu [Tên sản phẩm mới] với thiết kế gọn nhẹ và dễ dùng ngay từ ngày đầu.',
        },
        {
          type: 'promo',
          badge: 'Mới ra mắt',
          title: '[Tên sản phẩm mới] đã sẵn sàng đặt trước',
          body: 'Đặt trước trong tuần đầu tiên để nhận ưu đãi dành riêng cho khách hàng đăng ký {{topic_name}}.',
          buttonLabel: 'Khám phá sản phẩm',
          buttonUrl: STARTER_DEFAULT_URL_TOKEN,
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Dễ bắt đầu',
              text: 'Sử dụng ngay trong 5 phút với cấu hình mặc định gọn gàng cho doanh nghiệp nhỏ.',
            },
            {
              heading: 'Hỗ trợ tận tâm',
              text: 'Đội ngũ {{org_name}} đồng hành trực tiếp trong suốt quá trình triển khai.',
            },
          ],
        },
        { type: 'divider' },
        {
          type: 'text',
          tone: 'muted',
          text: 'Bạn muốn xem bản dùng thử hoặc nhận tư vấn nhanh? Chỉ cần phản hồi trực tiếp email này.',
        },
        { type: 'footer', text: 'Cảm ơn {{recipient_name}} đã luôn đồng hành cùng {{org_name}}.' },
      ],
    },
    en: {
      name: 'Product Launch',
      description: 'Announce a new product or release with key highlights and a clear call to action.',
      subject: '[QC] Introducing something new from {{org_name}} for {{recipient_name}}',
      preheader: 'Explore the latest release from {{org_name}} built for busy small businesses.',
      blocks: [
        { type: 'heading', level: 1, text: 'Meet our newest release at {{org_name}}' },
        {
          type: 'text',
          text: 'Hi {{recipient_name}},\n\nAfter months of customer feedback, {{org_name}} is excited to launch [Product Name], designed to help your team save hours every week with zero complex setup.',
        },
        {
          type: 'promo',
          badge: 'New release',
          title: '[Product Name] is now available',
          body: 'Early subscribers on {{topic_name}} receive priority onboarding and launch pricing through [dd/mm/yyyy].',
          buttonLabel: 'Explore the release',
          buttonUrl: STARTER_DEFAULT_URL_TOKEN,
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Ready in minutes',
              text: 'Practical defaults so you can get value right away without long training.',
            },
            {
              heading: 'Direct support',
              text: 'Our team at {{org_name}} is one reply away whenever you have a question.',
            },
          ],
        },
        { type: 'divider' },
        {
          type: 'text',
          tone: 'muted',
          text: 'Want a quick walkthrough? Simply reply to this email and we will schedule a short call.',
        },
        { type: 'footer', text: 'Thank you for being part of the {{org_name}} community.' },
      ],
    },
  },

  seasonal_promo: {
    category: 'promo',
    vi: {
      name: 'Khuyến mãi theo mùa',
      description: 'Chương trình ưu đãi dịp lễ, cuối tháng hoặc tri ân khách hàng với mốc thời gian rõ ràng.',
      subject: '[QC] Ưu đãi đặc biệt từ {{org_name}} dành riêng cho {{recipient_name}}',
      preheader: 'Nhận ưu đãi [20%] khi đặt hàng trước ngày [dd/mm/yyyy] tại {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Ưu đãi theo mùa dành riêng cho bạn' },
        {
          type: 'text',
          text: 'Xin chào {{recipient_name}},\n\nNhân dịp [Tên dịp lễ / cuối tháng], {{org_name}} gửi tặng chương trình ưu đãi tri ân đến khách hàng đã tin tưởng ủng hộ.',
        },
        {
          type: 'promo',
          badge: 'Ưu đãi giới hạn',
          title: 'Giảm [20%] toàn bộ [Danh mục sản phẩm]',
          body: 'Nhập mã [UUDAI20] khi thanh toán hoặc nhắn tin cho nhân viên tư vấn. Áp dụng đến hết ngày [dd/mm/yyyy].',
          buttonLabel: 'Nhận ưu đãi ngay',
          buttonUrl: STARTER_DEFAULT_URL_TOKEN,
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Giao hàng nhanh',
              text: 'Miễn phí vận chuyển cho đơn từ [500.000 VND] trên toàn quốc.',
            },
            {
              heading: 'Đổi trả linh hoạt',
              text: 'Hỗ trợ đổi trả trong vòng [7 ngày] nếu sản phẩm chưa phù hợp.',
            },
          ],
        },
        { type: 'divider' },
        { type: 'footer', text: 'Chương trình áp dụng cho khách hàng nhận {{topic_name}} từ {{org_name}}.' },
      ],
    },
    en: {
      name: 'Seasonal Promotion',
      description: 'Run a holiday or seasonal offer with a highlighted promo card and clear deadline.',
      subject: '[QC] A seasonal offer from {{org_name}} for {{recipient_name}}',
      preheader: 'Save [20%] on selected items before [dd/mm/yyyy] at {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Your seasonal thank-you offer is here' },
        {
          type: 'text',
          text: 'Hi {{recipient_name}},\n\nTo celebrate [Season / Holiday], {{org_name}} is sharing a limited-time offer exclusively with our subscribers.',
        },
        {
          type: 'promo',
          badge: 'Limited offer',
          title: 'Save [20%] on [Featured Collection]',
          body: 'Use code [SAVE20] at checkout before [dd/mm/yyyy] to lock in your discount.',
          buttonLabel: 'Claim your offer',
          buttonUrl: STARTER_DEFAULT_URL_TOKEN,
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Fast delivery',
              text: 'Complimentary shipping on orders above [$50].',
            },
            {
              heading: 'Easy returns',
              text: 'Hassle-free [7-day] exchanges if anything is not quite right.',
            },
          ],
        },
        { type: 'divider' },
        { type: 'footer', text: 'Offer available for {{topic_name}} subscribers of {{org_name}}.' },
      ],
    },
  },

  monthly_newsletter: {
    category: 'newsletter',
    vi: {
      name: 'Bản tin khách hàng tháng',
      description: 'Tổng hợp cập nhật định kỳ, mẹo hữu ích và tin tức nổi bật hàng tháng.',
      subject: '[QC] Bản tin tháng [MM/YYYY] từ {{org_name}}',
      preheader: 'Điểm tin tháng này: cập nhật mới, kinh nghiệm thực tế và lịch hoạt động của {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Bản tin tháng [MM/YYYY] tại {{org_name}}' },
        {
          type: 'text',
          text: 'Chào {{recipient_name}},\n\nCảm ơn bạn đã theo dõi {{topic_name}}. Dưới đây là những điểm nổi bật nhất trong tháng vừa qua mà {{org_name}} muốn chia sẻ cùng bạn.',
        },
        { type: 'divider' },
        {
          type: 'columns',
          columns: [
            {
              heading: '1. Cập nhật mới',
              text: '[Tóm tắt ngắn gọn 1 cải tiến sản phẩm hoặc dịch vụ mới ra mắt trong tháng].',
            },
            {
              heading: '2. Mẹo áp dụng nhanh',
              text: '[Chia sẻ 1 kinh nghiệm thực tế giúp khách hàng tiết kiệm thời gian hoặc chi phí].',
            },
          ],
        },
        {
          type: 'promo',
          badge: 'Bài viết nổi bật',
          title: '[Tiêu đề bài hướng dẫn hữu ích tháng này]',
          body: 'Đọc nhanh trong 3 phút với ví dụ thực tế dành cho chủ doanh nghiệp nhỏ và đội ngũ vận hành.',
          buttonLabel: 'Đọc bài viết',
          buttonUrl: STARTER_DEFAULT_URL_TOKEN,
        },
        { type: 'footer', text: 'Bạn muốn chúng tôi viết về chủ đề nào tháng tới? Hãy trả lời trực tiếp email này.' },
      ],
    },
    en: {
      name: 'Monthly Newsletter',
      description: 'Share monthly business updates, practical tips, and featured stories with subscribers.',
      subject: '[QC] {{org_name}} monthly digest for [Month YYYY]',
      preheader: 'Highlights from this month: product updates, practical tips, and upcoming news.',
      blocks: [
        { type: 'heading', level: 1, text: '[Month YYYY] digest from {{org_name}}' },
        {
          type: 'text',
          text: 'Hi {{recipient_name}},\n\nThank you for reading {{topic_name}}. Here is a quick roundup of what is new at {{org_name}} this month.',
        },
        { type: 'divider' },
        {
          type: 'columns',
          columns: [
            {
              heading: '1. What is new',
              text: '[Summarize one key improvement or milestone shipped this month].',
            },
            {
              heading: '2. Quick tip',
              text: '[Share one actionable tip customers can put to work in 5 minutes].',
            },
          ],
        },
        {
          type: 'promo',
          badge: 'Featured guide',
          title: '[Title of this month featured article or playbook]',
          body: 'A concise 3-minute read with real examples tailored for small teams.',
          buttonLabel: 'Read the guide',
          buttonUrl: STARTER_DEFAULT_URL_TOKEN,
        },
        { type: 'footer', text: 'Have a topic you want covered next month? Hit reply and let {{org_name}} know.' },
      ],
    },
  },

  event_invite: {
    category: 'event',
    vi: {
      name: 'Mời sự kiện & hội thảo',
      description: 'Thư mời hội thảo trực tuyến, workshop hoặc buổi gặp mặt khách hàng kèm lịch trình.',
      subject: '[QC] Thư mời tham dự [Tên sự kiện] cùng {{org_name}}',
      preheader: 'Đăng ký giữ chỗ miễn phí vào lúc [09:30 ngày dd/mm/yyyy] cùng {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Trân trọng kính mời {{recipient_name}}' },
        {
          type: 'text',
          text: 'Xin chào {{recipient_name}},\n\n{{org_name}} tổ chức buổi [Hội thảo / Workshop: Tên chủ đề] nhằm chia sẻ kinh nghiệm thực chiến và giải đáp trực tiếp các tình huống thường gặp.',
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Thời gian & Địa điểm',
              text: 'Thời gian: [09:30 - 11:00, ngày dd/mm/yyyy]\nHình thức: [Trực tuyến / Địa chỉ tổ chức]',
            },
            {
              heading: 'Nội dung chính',
              text: '- [Chủ đề chia sẻ 1]\n- [Chủ đề chia sẻ 2]\n- Hỏi đáp trực tiếp cùng diễn giả',
            },
          ],
        },
        { type: 'button', label: 'Đăng ký giữ chỗ', url: STARTER_DEFAULT_URL_TOKEN },
        { type: 'divider' },
        {
          type: 'text',
          tone: 'muted',
          text: 'Số lượng chỗ có hạn để đảm bảo trao đổi sâu. Chúng tôi sẽ gửi đường dẫn nhắc lịch trước 24 giờ.',
        },
        { type: 'footer', text: 'Hẹn gặp {{recipient_name}} tại sự kiện của {{org_name}}.' },
      ],
    },
    en: {
      name: 'Event & Webinar Invite',
      description: 'Invite customers to a workshop, webinar, or meetup with schedule details and registration CTA.',
      subject: '[QC] You are invited to [Event Name] with {{org_name}}',
      preheader: 'Reserve your spot for [dd/mm/yyyy at 09:30] hosted by {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Join us for [Event Name]' },
        {
          type: 'text',
          text: 'Hi {{recipient_name}},\n\n{{org_name}} is hosting [Workshop / Webinar Name] to share practical lessons and answer your questions live.',
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'When & Where',
              text: 'Date: [dd/mm/yyyy, 09:30 - 11:00]\nFormat: [Online webinar / Venue address]',
            },
            {
              heading: 'Agenda',
              text: '- [Session highlight 1]\n- [Session highlight 2]\n- Open Q&A with our team',
            },
          ],
        },
        { type: 'button', label: 'Reserve your seat', url: STARTER_DEFAULT_URL_TOKEN },
        { type: 'divider' },
        {
          type: 'text',
          tone: 'muted',
          text: 'Seats are capped to keep the session interactive. Registered guests receive a reminder 24 hours ahead.',
        },
        { type: 'footer', text: 'We look forward to seeing you there, {{org_name}}.' },
      ],
    },
  },

  welcome_new: {
    category: 'welcome',
    vi: {
      name: 'Chào mừng khách mới',
      description: 'Lời chào thân thiện cho người vừa đăng ký kèm bước bắt đầu nhanh và kênh hỗ trợ.',
      subject: '[QC] Chào mừng {{recipient_name}} đến với {{org_name}}',
      preheader: 'Cảm ơn bạn đã đăng ký {{topic_name}}. Xem 3 cách bắt đầu nhanh cùng {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Chào mừng {{recipient_name}} đến với {{org_name}}' },
        {
          type: 'text',
          text: 'Xin chào {{recipient_name}},\n\nCảm ơn bạn đã đăng ký nhận {{topic_name}} từ {{org_name}}. Chúng tôi chỉ gửi những thông tin thực sự hữu ích và tôn trọng hộp thư của bạn.',
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Bước 1: Khám phá',
              text: 'Xem nhanh danh mục sản phẩm và dịch vụ nổi bật của chúng tôi.',
            },
            {
              heading: 'Bước 2: Kết nối',
              text: 'Lưu địa chỉ email này để không bỏ lỡ ưu đãi và hướng dẫn mới.',
            },
            {
              heading: 'Bước 3: Nhận hỗ trợ',
              text: 'Trả lời email này bất cứ lúc nào khi bạn cần tư vấn nhanh.',
            },
          ],
        },
        { type: 'button', label: 'Bắt đầu khám phá', url: STARTER_DEFAULT_URL_TOKEN },
        { type: 'footer', text: 'Rất vui được đồng hành cùng {{recipient_name}} tại {{org_name}}.' },
      ],
    },
    en: {
      name: 'Welcome New Subscriber',
      description: 'Greet new subscribers warmly with quick next steps and how to reach your team.',
      subject: '[QC] Welcome to {{org_name}}, {{recipient_name}}',
      preheader: 'Thanks for joining {{topic_name}}. Here are three quick ways to get started.',
      blocks: [
        { type: 'heading', level: 1, text: 'Welcome to {{org_name}}, {{recipient_name}}' },
        {
          type: 'text',
          text: 'Hi {{recipient_name}},\n\nThanks for subscribing to {{topic_name}} from {{org_name}}. We keep our emails practical, concise, and respectful of your inbox.',
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Step 1: Explore',
              text: 'Browse our most popular products and guides tailored for growing teams.',
            },
            {
              heading: 'Step 2: Stay updated',
              text: 'Receive curated updates, tips, and subscriber-only invitations.',
            },
            {
              heading: 'Step 3: Say hello',
              text: 'Reply to this email anytime if you need help from a real person.',
            },
          ],
        },
        { type: 'button', label: 'Get started', url: STARTER_DEFAULT_URL_TOKEN },
        { type: 'footer', text: 'Glad to have you with us at {{org_name}}.' },
      ],
    },
  },

  post_purchase_care: {
    category: 'care',
    vi: {
      name: 'Chăm sóc & khảo sát sau mua',
      description: 'Cảm ơn khách hàng sau đơn hàng, gửi hướng dẫn sử dụng và mời góp ý nhanh.',
      subject: '[QC] {{org_name}} hỏi thăm trải nghiệm đơn hàng của {{recipient_name}}',
      preheader: 'Mọi thứ có đúng như mong đợi không? Gửi góp ý nhanh trong 30 giây cho {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Cảm ơn {{recipient_name}} đã tin tưởng {{org_name}}' },
        {
          type: 'text',
          text: 'Xin chào {{recipient_name}},\n\nHy vọng bạn đã nhận được sản phẩm và hài lòng với trải nghiệm vừa qua tại {{org_name}}. Nếu cần hướng dẫn sử dụng hoặc bảo hành, đội ngũ của chúng tôi luôn sẵn sàng hỗ trợ.',
        },
        {
          type: 'promo',
          badge: 'Chăm sóc khách hàng',
          title: 'Dành 30 giây chia sẻ cảm nhận của bạn',
          body: 'Mỗi góp ý của bạn giúp {{org_name}} cải thiện chất lượng sản phẩm và phục vụ chu đáo hơn mỗi ngày.',
          buttonLabel: 'Gửi đánh giá nhanh',
          buttonUrl: STARTER_DEFAULT_URL_TOKEN,
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Hướng dẫn sử dụng',
              text: 'Xem mẹo bảo quản và sử dụng bền đẹp ngay trên trang hỗ trợ của chúng tôi.',
            },
            {
              heading: 'Hỗ trợ trực tiếp',
              text: 'Cần đổi trả hoặc giải đáp? Phản hồi trực tiếp email này để được xử lý trong ngày.',
            },
          ],
        },
        { type: 'footer', text: 'Cảm ơn bạn đã chọn {{org_name}} đồng hành.' },
      ],
    },
    en: {
      name: 'Post-Purchase Care & Survey',
      description: 'Thank customers after a purchase, share care tips, and invite quick feedback.',
      subject: '[QC] How is everything with your {{org_name}} order, {{recipient_name}}?',
      preheader: 'Share 30-second feedback or reply if you need any help from {{org_name}}.',
      blocks: [
        { type: 'heading', level: 1, text: 'Thank you for your order, {{recipient_name}}' },
        {
          type: 'text',
          text: 'Hi {{recipient_name}},\n\nWe hope you are enjoying your recent purchase from {{org_name}}. If you have any questions about setup, care, or warranty, just reply to this email.',
        },
        {
          type: 'promo',
          badge: 'Customer care',
          title: 'Share a quick 30-second review',
          body: 'Your honest feedback helps {{org_name}} improve our products and service for every customer.',
          buttonLabel: 'Share feedback',
          buttonUrl: STARTER_DEFAULT_URL_TOKEN,
        },
        {
          type: 'columns',
          columns: [
            {
              heading: 'Care tips',
              text: 'Check our quick guide to get the most out of your purchase from day one.',
            },
            {
              heading: 'Need assistance?',
              text: 'Reply directly to this email and our support team will follow up promptly.',
            },
          ],
        },
        { type: 'footer', text: 'Thank you again for choosing {{org_name}}.' },
      ],
    },
  },
};

export interface StarterTemplateOptions {
  localizationPack?: LocalizationPack | undefined;
  publicUrl?: string | null | undefined;
  qcLabelEnabled?: boolean | undefined;
}

function hydrateStarterBlocks(blocks: readonly EmailBlock[], defaultUrl: string): EmailBlock[] {
  return blocks.map((block) => {
    const cloned = structuredClone(block);
    if (cloned.type === 'button' && cloned.url === STARTER_DEFAULT_URL_TOKEN) {
      cloned.url = defaultUrl;
    } else if (cloned.type === 'promo' && cloned.buttonUrl === STARTER_DEFAULT_URL_TOKEN) {
      cloned.buttonUrl = defaultUrl;
    }
    return cloned;
  });
}

export function starterTemplateFor(
  id: EmailStarterTemplateId,
  locale: EmailTemplateLocale,
  options?: StarterTemplateOptions,
): EmailStarterTemplate {
  const def = STARTER_DEFINITIONS[id];
  const copy = def[locale];
  const defaultUrl = resolveEmailDefaultPublicUrl({
    explicitPublicUrl: options?.publicUrl,
    localizationPack: options?.localizationPack ?? (locale === 'en' ? 'global' : 'vn'),
  });
  const includeQcPrefix =
    options?.qcLabelEnabled ??
    (options?.localizationPack !== undefined ? defaultQcLabelForPack(options.localizationPack) : true);
  return {
    id,
    category: def.category,
    locale,
    name: copy.name,
    description: copy.description,
    subject: includeQcPrefix ? normalizeCampaignSubject(copy.subject, true) : stripQcPrefix(copy.subject),
    preheader: copy.preheader,
    blocks: hydrateStarterBlocks(copy.blocks, defaultUrl),
    allowedFields: [...EMAIL_CAMPAIGN_MERGE_FIELDS],
  };
}

export function allStarterTemplates(filter?: {
  locale?: EmailTemplateLocale | undefined;
  category?: EmailStarterTemplateCategory | undefined;
  localizationPack?: LocalizationPack | undefined;
  publicUrl?: string | null | undefined;
  qcLabelEnabled?: boolean | undefined;
}): EmailStarterTemplate[] {
  const locales: readonly EmailTemplateLocale[] = filter?.locale ? [filter.locale] : ['vi', 'en'];
  const list: EmailStarterTemplate[] = [];
  const options: StarterTemplateOptions | undefined =
    filter?.localizationPack !== undefined || filter?.publicUrl !== undefined || filter?.qcLabelEnabled !== undefined
      ? {
          localizationPack: filter.localizationPack,
          publicUrl: filter.publicUrl,
          qcLabelEnabled: filter.qcLabelEnabled,
        }
      : undefined;
  for (const id of EMAIL_STARTER_TEMPLATE_IDS) {
    if (filter?.category && STARTER_DEFINITIONS[id].category !== filter.category) continue;
    for (const locale of locales) {
      list.push(starterTemplateFor(id, locale, options));
    }
  }
  return list;
}
