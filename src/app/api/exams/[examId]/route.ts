import { NextResponse } from "next/server";
import { jsonError } from "@/lib/errors";
import { requireSessionUser } from "@/lib/api/session";
import {
  assertTeacherOwnsExam,
  formatDateYmd,
} from "@/lib/exams/service";
import { getExamStructureQuestions } from "@/lib/jobs/analyze-exam";
import { prisma } from "@/lib/prisma";
import { isClassInactive } from "@/lib/subjects/archive";

type Ctx = { params: Promise<{ examId: string }> };

export async function GET(_request: Request, context: Ctx) {
  try {
    const user = await requireSessionUser();
    const { examId } = await context.params;

    if (user.role === "TEACHER" || user.role === "ADMIN") {
      const exam = await assertTeacherOwnsExam(user, examId);
      const structureQuestions =
        (await getExamStructureQuestions(examId)) ?? [];
      const scriptIds = exam.assets
        .filter((asset) => asset.kind === "STUDENT_SCRIPT")
        .map((asset) => asset.id);
      const scripts =
        scriptIds.length === 0
          ? []
          : await prisma.submission.findMany({
              where: {
                schoolId: exam.schoolId,
                OR: [
                  { assetId: { in: scriptIds } },
                  { pages: { some: { id: { in: scriptIds } } } },
                ],
              },
              include: {
                student: { select: { name: true, email: true } },
                pages: { select: { id: true } },
              },
            });
      const studentByAsset = new Map<string, string | null>();
      for (const row of scripts) {
        const displayName =
          row.student.name?.trim() || row.student.email.split("@")[0] || null;
        if (row.assetId) studentByAsset.set(row.assetId, displayName);
        for (const page of row.pages) {
          studentByAsset.set(page.id, displayName);
        }
      }
      return NextResponse.json({
        exam: {
          id: exam.id,
          title: exam.title,
          examDate: formatDateYmd(exam.examDate),
          classSubjectId: exam.classSubjectId,
          classSubject: {
            id: exam.classSubject.id,
            name: exam.classSubject.name,
            subjectCode: exam.classSubject.subjectCode,
          },
          structureLlmModel: exam.structureLlmModel,
          structureQuestions,
          assets: exam.assets.map((a) => ({
            id: a.id,
            kind: a.kind,
            originalName: a.originalName,
            mimeType: a.mimeType,
            createdAt: a.createdAt.toISOString(),
            studentName: studentByAsset.get(a.id) ?? null,
          })),
          latestStructureJobs: exam.analysisJobs.map((j) => ({
            id: j.id,
            status: j.status,
            llmModel: j.llmModel,
            errorMessage: j.errorMessage,
            startedAt: j.startedAt?.toISOString() ?? null,
            createdAt: j.createdAt.toISOString(),
            finishedAt: j.finishedAt?.toISOString() ?? null,
          })),
          archived: isClassInactive(exam.classSubject),
        },
      });
    }

    if (user.role === "STUDENT") {
      if (!user.schoolId) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      const exam = await prisma.exam.findFirst({
        where: { id: examId, schoolId: user.schoolId },
        include: {
          classSubject: true,
          submissions: {
            where: { studentId: user.id },
            include: {
              analysisJobs: { orderBy: { createdAt: "desc" }, take: 3 },
            },
          },
        },
      });
      if (!exam) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      const enrolled = await prisma.enrollment.findFirst({
        where: {
          classSubjectId: exam.classSubjectId,
          userId: user.id,
          schoolId: user.schoolId,
          role: "STUDENT",
        },
      });
      if (!enrolled) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      const submission = exam.submissions[0] ?? null;
      const archived = isClassInactive(exam.classSubject);
      return NextResponse.json({
        exam: {
          id: exam.id,
          title: exam.title,
          examDate: formatDateYmd(exam.examDate),
          classSubject: {
            id: exam.classSubject.id,
            name: exam.classSubject.name,
            subjectCode: exam.classSubject.subjectCode,
          },
          structureLlmModel: exam.structureLlmModel,
          archived,
          submission: archived
            ? null
            : submission
              ? {
                  id: submission.id,
                  status: submission.status,
                  scoringLlmModel: submission.scoringLlmModel,
                  errorMessage: submission.errorMessage,
                  jobs: submission.analysisJobs.map((j) => ({
                    id: j.id,
                    status: j.status,
                    errorMessage: j.errorMessage,
                  })),
                }
              : null,
        },
      });
    }

    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  } catch (error) {
    const { body, status } = jsonError(error, "Could not load exam", 500);
    return NextResponse.json(body, { status });
  }
}
