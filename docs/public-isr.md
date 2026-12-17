# Caché de la web pública

Next.js renderiza las páginas del grupo `(public)` y `/sitemap.xml` cuando
recibe la solicitud. Los slugs de profesores y clases se resuelven con el
catálogo publicado, incluidos los que se agregaron después del despliegue.
Así, un build de Vercel Services puede completarse aunque la API anterior
esté apagada. El binding `API_INTERNAL_URL` está disponible en el runtime.

Next.js conserva los resultados correctos de catálogo, redes e imágenes en
su Data Cache durante 300 segundos. El primer acceso necesita una respuesta
válida de la API. Cuando toca renovar una entrada existente, un error
conserva los últimos datos correctos. Las lecturas tienen 20 segundos de
timeout por intento, con un único reintento tras un segundo ante un error de
red, un timeout o un estado 502, 503 o 504. Las rutas operativas quedan
fuera de esta caché.

En desarrollo separado la web usa `NEXT_PUBLIC_API_URL` y, si falta, la API
en `http://localhost:4000/api`. Para verificar un build de producción contra
una API local podés iniciar Next.js con `API_INTERNAL_URL` apuntando al
origen de la API. En Vercel esa variable la genera el binding.

La revalidación temporal refleja los cambios del backoffice. El tag
`public-site` está disponible si más adelante se agrega invalidación
inmediata al publicar.
