-- Books can have more than one author. The main author stays on "books"
-- (author / authorProfileId); extra authors are listed here in display order.
-- Additive only: no existing data changes.

CREATE TABLE "book_co_authors" (
    "bookId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "book_co_authors_pkey" PRIMARY KEY ("bookId","authorId")
);

CREATE INDEX "book_co_authors_authorId_idx" ON "book_co_authors"("authorId");

ALTER TABLE "book_co_authors" ADD CONSTRAINT "book_co_authors_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "books"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "book_co_authors" ADD CONSTRAINT "book_co_authors_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "book_authors"("id") ON DELETE CASCADE ON UPDATE CASCADE;
