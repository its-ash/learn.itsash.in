import routes from "../../generated/routes.json";

const SITE_URL = "https://learn.itsash.in";

export default defineEventHandler((event) => {
  setHeader(event, "content-type", "application/xml; charset=utf-8");

  const urls = ["/", ...routes]
    .map(
      (route) =>
        `  <url><loc>${SITE_URL}${route}</loc><changefreq>weekly</changefreq><priority>${route === "/" ? "1.0" : "0.7"}</priority></url>`
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
});
