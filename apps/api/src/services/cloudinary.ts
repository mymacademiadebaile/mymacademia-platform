import { randomUUID } from "node:crypto";
import { v2 as cloudinary, type UploadApiResponse } from "cloudinary";
import { AppError } from "../common/http/app-error";
import { env } from "../config/env";

let configured = false;

export function getCloudinary() {
  if (
    !env.CLOUDINARY_CLOUD_NAME ||
    !env.CLOUDINARY_API_KEY ||
    !env.CLOUDINARY_API_SECRET
  ) {
    throw new AppError(
      503,
      "El servicio de archivos no está configurado",
      "CLOUDINARY_NOT_CONFIGURED"
    );
  }

  if (!configured) {
    cloudinary.config({
      cloud_name: env.CLOUDINARY_CLOUD_NAME,
      api_key: env.CLOUDINARY_API_KEY,
      api_secret: env.CLOUDINARY_API_SECRET,
      secure: true
    });

    configured = true;
  }

  return cloudinary;
}

export function uploadBuffer(
  buffer: Buffer,
  options: { folder: string; publicId?: string }
): Promise<UploadApiResponse> {
  const client = getCloudinary();

  return new Promise((resolve, reject) => {
    const stream = client.uploader.upload_stream(
      {
        folder: options.folder,
        public_id: options.publicId,
        resource_type: "auto",
        overwrite: true
      },
      (error, result) => {
        if (error || !result) {
          reject(error ?? new Error("No se pudo cargar el archivo"));
          return;
        }

        resolve(result);
      }
    );

    stream.end(buffer);
  });
}

/**
 * Uploads a financial document (transfer proof) as an authenticated asset: it cannot be opened
 * with a plain URL, only through a short-lived signed link. Every upload gets its own public id,
 * so a replacement never erases the previous proof.
 */
export function uploadPrivateBuffer(
  buffer: Buffer,
  options: { folder: string; publicId: string }
): Promise<UploadApiResponse> {
  const client = getCloudinary();

  return new Promise((resolve, reject) => {
    const stream = client.uploader.upload_stream(
      {
        folder: options.folder,
        public_id: options.publicId,
        resource_type: "auto",
        type: "authenticated",
        overwrite: false
      },
      (error, result) => {
        if (error || !result) {
          reject(error ?? new Error("No se pudo cargar el archivo"));
          return;
        }

        resolve(result);
      }
    );

    stream.end(buffer);
  });
}

const proofFormats = ["jpg", "jpeg", "png", "webp", "pdf"];
const proofMaxBytes = 5 * 1024 * 1024;

function collectionProofPrefix(organizationId: string, collectionId: string) {
  return `mym-academia/${organizationId}/collection-proofs/collection-${collectionId}-`;
}

/** Signs one private asset ID so the attachment can bypass the function body limit. */
export function signCollectionProofUpload(organizationId: string, collectionId: string) {
  const client = getCloudinary();
  const params = {
    public_id: `${collectionProofPrefix(organizationId, collectionId)}${randomUUID()}`,
    allowed_formats: proofFormats.join(","),
    overwrite: "false",
    type: "authenticated",
    timestamp: String(Math.floor(Date.now() / 1000))
  };

  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME!,
    apiKey: env.CLOUDINARY_API_KEY!,
    signature: client.utils.api_sign_request(params, env.CLOUDINARY_API_SECRET!),
    params
  };
}

export async function confirmCollectionProofUpload(organizationId: string, collectionId: string, publicId: string) {
  const prefix = collectionProofPrefix(organizationId, collectionId);
  const uploadId = publicId.slice(prefix.length);
  if (!publicId.startsWith(prefix) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uploadId)) {
    throw new AppError(422, "El archivo no corresponde a este cobro", "INVALID_PROOF");
  }

  const client = getCloudinary();
  const options = { resource_type: "image", type: "authenticated" };
  const asset = await client.api.resource(publicId, options);
  if (asset.public_id !== publicId || asset.type !== "authenticated" || asset.resource_type !== "image" ||
      !proofFormats.includes(asset.format) || typeof asset.bytes !== "number" ||
      asset.bytes <= 0 || asset.bytes > proofMaxBytes) {
    await client.uploader.destroy(publicId, options).catch(() => undefined);
    throw new AppError(422, "El comprobante debe ser una imagen o un PDF de hasta 5 MB", "INVALID_PROOF");
  }

  return { publicId, resourceType: "image", format: asset.format as string };
}

/** Signed link to a private asset, valid for a few minutes. */
export function privateAssetUrl(asset: { publicId: string; resourceType: string; format?: string }, ttlSeconds = 300) {
  const client = getCloudinary();
  return client.utils.private_download_url(asset.publicId, asset.format ?? "", {
    resource_type: asset.resourceType,
    type: "authenticated",
    expires_at: Math.floor(Date.now() / 1000) + ttlSeconds
  });
}
