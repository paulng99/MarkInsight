import { NextResponse } from "next/server";
import { z } from "zod";
import { AppError, jsonError } from "@/lib/errors";
import { requireSessionUser } from "@/lib/api/session";
import { assertTeacherOwnsExam } from "@/lib/exams/service";
import { syncExamStructureCache } from "@/lib/jobs/analyze-exam";
import { prisma } from "@/lib/prisma";
import { assertClassIsActive } from "@/lib/subjects/archive";

type Ctx = { params: Promise<{ examId: string }> };

const patchSchema = z.object({
  questionKey: z.string().trim().min(1).max(64),
  maxScore: z.number().finite().min(0).max(500).optional(),
  stem: z.string().max(12_000).optional(),
  prompt: z.string().max(12_000).optional(),
  modelAnswer: z.string().max(12_000).optional(),
  markingCriteria: z.string().max(12_000).optional(),
});

/** Allow teachers/admins to review and correct extracted question wording, marks, and mark schemes. */
export async function PATCH(request: Request, context: Ctx) {
  try {
    const user = await requireSessionUser();
    if (user.role !== "TEACHER" && user.role !== "ADMIN") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const { examId } = await context.params;
    const exam = await assertTeacherOwnsExam(user, examId);
    assertClassIsActive(exam.classSubject);

    const raw = await request.json().catch(() => null);
    const parsed = patchSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AppError("Invalid question update payload", 400, "invalid_payload");
    }

    const { questionKey, maxScore, stem, prompt, modelAnswer, markingCriteria } = parsed.data;
    const existing = await prisma.examStructureItem.findFirst({
      where: { examId, schoolId: exam.schoolId, questionKey },
    });
    if (!existing) {
      throw new AppError("Question not found", 404, "question_not_found");
    }

    const data: {
      maxScore?: number;
      stem?: string;
      prompt?: string;
      modelAnswer?: string;
      markingCriteria?: string;
    } = {};
    if (maxScore !== undefined) data.maxScore = maxScore;
    if (stem !== undefined) data.stem = stem;
    if (prompt !== undefined) data.prompt = prompt;
    if (modelAnswer !== undefined) data.modelAnswer = modelAnswer;
    if (markingCriteria !== undefined) data.markingCriteria = markingCriteria;

    const updated = await prisma.examStructureItem.update({
      where: { id: existing.id },
      data,
    });
    await syncExamStructureCache(examId);

    return NextResponse.json({ item: updated });
  } catch (error) {
    const { body, status } = jsonError(error, "Could not update question", 500);
    return NextResponse.json(body, { status });
  }
}
