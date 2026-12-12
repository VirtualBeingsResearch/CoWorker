/**
 * Blobs in an S3 bucket, which is also how MinIO and the other self-hosted
 * stores are addressed.
 *
 * The client is the AWS SDK's (Apache-2.0); the MinIO SDK itself is AGPL and
 * is not used here. A key is `<space_id>/<sha256>`: two parts of a fixed
 * alphabet that cannot name anything but an object.
 */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import type { BlobBytes } from '@coworker/platform-core'

export interface S3BlobOptions {
  /** Where the store is, such as `https://s3.example.test` or `http://minio:9000`. */
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  region?: string
  /** Self-hosted stores name a bucket in the path rather than in the host name. On by default. */
  forcePathStyle?: boolean
}

const clientOf = (options: S3BlobOptions): S3Client =>
  new S3Client({
    endpoint: options.endpoint,
    region: options.region ?? 'us-east-1',
    forcePathStyle: options.forcePathStyle ?? true,
    credentials: {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
    },
  })

export class S3BlobBytes implements BlobBytes {
  private readonly client: S3Client
  private readonly bucket: string

  constructor(options: S3BlobOptions) {
    this.bucket = options.bucket
    this.client = clientOf(options)
  }

  async write(key: string, data: Uint8Array): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: data,
        ContentLength: data.byteLength,
      }),
    )
  }

  async read(key: string, range?: { start: number; end: number }): Promise<Uint8Array | undefined> {
    // A range with nothing in it asks the store for nothing.
    if (range && range.end <= range.start) return new Uint8Array(0)
    let object
    try {
      object = await this.fetch(key, range ? `bytes=${range.start}-${range.end - 1}` : undefined)
    } catch (thrown) {
      // A range past the end of the object is refused as unsatisfiable: it is empty.
      if (statusOf(thrown) === 416) return new Uint8Array(0)
      throw thrown
    }
    return object && object.Body!.transformToByteArray()
  }

  async remove(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }))
    } catch (thrown) {
      if (isAbsent(thrown)) return false
      throw thrown
    }
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
    return true
  }

  /** The object's content, or `undefined` when the store has no such object. */
  private async fetch(key: string, range?: string) {
    try {
      return await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(range ? { Range: range } : {}) }),
      )
    } catch (thrown) {
      if (isAbsent(thrown)) return undefined
      throw thrown
    }
  }
}

/**
 * Makes sure the bucket is there before anything is written to it. A
 * self-hosted store starts empty, and the first write would fail on a bucket
 * nobody made. Says whether this had to make it.
 */
export async function ensureS3Bucket(options: S3BlobOptions): Promise<'present' | 'created'> {
  const client = clientOf(options)
  try {
    try {
      await client.send(new HeadBucketCommand({ Bucket: options.bucket }))
      return 'present'
    } catch (thrown) {
      if (!isAbsent(thrown)) throw thrown
    }
    // A bucket made by whoever got there first is as good as one made here.
    await client
      .send(new CreateBucketCommand({ Bucket: options.bucket }))
      .catch((thrown: unknown) => {
        const name = thrown instanceof Error ? thrown.name : ''
        if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw thrown
      })
    return 'created'
  } finally {
    client.destroy()
  }
}

/** The HTTP status the store answered a failed request with, if it says. */
const statusOf = (error: unknown): number | undefined =>
  typeof error === 'object' && error !== null && '$metadata' in error
    ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode
    : undefined

/** Whether the store answered that the object is not there. */
const isAbsent = (error: unknown): boolean => {
  const name = error instanceof Error ? error.name : ''
  return name === 'NoSuchKey' || name === 'NotFound' || statusOf(error) === 404
}
