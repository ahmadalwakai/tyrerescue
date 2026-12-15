import type { Metadata } from 'next';
import { articles, CATEGORIES, getFeaturedArticles } from '@/lib/blog/articles';
import { JsonLd } from '@/components/seo/JsonLd';
import { getBreadcrumbSchema } from '@/lib/seo/schemas';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { BlogIndexContent } from './BlogIndexContent';

const SITE_URL = 'https://www.tyrerescue.uk';

export const metadata: Metadata = buildPageMetadata({
  title: 'Tyre Advice & Scotland City Guides',
  description:
    'Tyre guides for Scotland — emergency tips, tyre care advice and local coverage guides for Glasgow, Edinburgh, Aberdeen, Inverness, the Highlands and Islands.',
  path: '/blog',
  socialTitle: 'Tyre Advice & Scotland City Guides | Tyre Rescue',
  socialDescription:
    'Mobile tyre fitting guides for every corner of Scotland — from Glasgow to Shetland. Emergency tips, local coverage info, and tyre maintenance advice.',
});

function getArticleListSchema() {
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'Tyre Advice & Scotland City Guides',
    description: 'Mobile tyre fitting guides and tyre advice for Scotland',
    url: `${SITE_URL}/blog`,
    numberOfItems: articles.length,
    itemListElement: articles.map((article, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      url: `${SITE_URL}/blog/${article.slug}`,
      name: article.title,
    })),
  };
}

export default function BlogPage() {
  return (
    <>
      <JsonLd
        data={getBreadcrumbSchema([
          { name: 'Home', path: '/' },
          { name: 'Blog', path: '/blog' },
        ])}
      />
      <JsonLd data={getArticleListSchema()} />
      <BlogIndexContent
        articles={articles}
        categories={CATEGORIES}
        featuredArticles={getFeaturedArticles()}
      />
    </>
  );
}
