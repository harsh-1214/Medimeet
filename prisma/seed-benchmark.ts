import { PrismaClient } from "@prisma/client";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const prisma = new PrismaClient();

const BENCH_EMAIL_SUFFIX = "@bench-test.local";
const TOTAL_RECORDS = 10_000;
const BATCH_SIZE = 5_000;
const BATCH_PAUSE_MS = 1_000;
const STATE_FILE = path.join(os.tmpdir(), "medimeet-bench-state.json");

// Lowercased specializations matching src/lib/constants.ts & src/actions/user.ts
const SPECIALIZATIONS = [
  "dentist",
  "gastroenterologist",
  "hematologist",
  "infectious disease specialist",
  "nephrologist",
  "neurologist",
  "obstetrician/gynecologist",
  "oncologist",
  "ophthalmologist",
  "orthopedic surgeon",
  "otolaryngologist (ent specialist)",
  "pathologist",
  "physiatrist (physical medicine and rehabilitation specialist)",
  "plastic surgeon",
  "psychiatrist",
  "pulmonologist",
  "radiologist",
  "rheumatologist",
  "urologist",
];

const FIRST_NAMES = [
  "Aarav", "Aditi", "Ananya", "Arjun", "Bhavna", "Chirag", "Deepak", "Divya",
  "Esha", "Gaurav", "Harsh", "Ishaan", "Jaya", "Karan", "Kavya", "Manish",
  "Meera", "Nikhil", "Nisha", "Pooja", "Pranav", "Priya", "Rahul", "Rhea",
  "Rohan", "Sanya", "Siddharth", "Sneha", "Vikram", "Zoya",
];

const LAST_NAMES = [
  "Agarwal", "Bhat", "Chatterjee", "Chopra", "Das", "Desai", "Gandhi", "Gupta",
  "Iyer", "Jain", "Joshi", "Kapoor", "Khan", "Kulkarni", "Malhotra", "Mehta",
  "Menon", "Mishra", "Nair", "Patel", "Rao", "Reddy", "Sen", "Shah",
  "Sharma", "Singh", "Subramanian", "Verma", "Yadav", "Zaveri",
];

const QUALIFICATIONS = [
  ["MBBS", "MD"],
  ["MBBS", "MS"],
  ["BDS", "MDS"],
  ["MBBS", "DNB"],
  ["MBBS", "DM"],
];

// Matches fee buckets in src/lib/doctor-service.ts (0-500, 500-1000, 1000-2000, 2000+)
const FEE_VALUES = [250, 400, 500, 650, 800, 950, 1000, 1250, 1600, 2000, 2500, 3000];
const GENDERS = ["male", "female"] as const;

interface BenchState {
  originalUserCount: number;
  originalDoctorCount: number;
  beforeStats?: {
    stage: string;
    stageChain: string;
    totalDocsExamined: number;
    totalKeysExamined: number;
    nReturned: number;
    executionTimeMillis: number;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function generateObjectId(index: number, runSalt: number): string {
  const tsHex = Math.floor(Date.now() / 1000)
    .toString(16)
    .padStart(8, "0")
    .slice(0, 8);
  const saltHex = runSalt.toString(16).padStart(6, "0").slice(0, 6);
  const counterHex = index.toString(16).padStart(10, "0").slice(-10);
  return `${tsHex}${saltHex}${counterHex}`;
}

function readState(): Partial<BenchState> {
  if (!fs.existsSync(STATE_FILE)) return {};
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as Partial<BenchState>;
}

function writeState(patch: Partial<BenchState>) {
  const next = { ...readState(), ...patch };
  fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), "utf8");
}

function formatPlanStages(plan: any): string {
  if (!plan || typeof plan !== "object") return "UNKNOWN";
  const stages: string[] = [];
  let cursor = plan;
  while (cursor && cursor.stage) {
    stages.push(cursor.stage);
    cursor = cursor.inputStage ?? (Array.isArray(cursor.inputStages) ? cursor.inputStages[0] : null);
  }
  return stages.join(" -> ");
}

function buildDoctorExplainFilter() {
  // Mirrors src/lib/doctor-service.ts multi-filter query on the Doctor collection:
  // specialization ("dentist"), gender ("male"), fees (500-1000), experience (>= 5),
  // sorted by experience DESC, _id ASC.
  return {
    filter: {
      specializations: "dentist",
      gender: "male",
      fees: { $gte: 500, $lte: 1000 },
      experience: { $gte: 5 },
    },
    sort: { experience: -1, _id: 1 },
  };
}

async function seed() {
  const existingBenchUsers = await prisma.user.count({
    where: { email: { endsWith: BENCH_EMAIL_SUFFIX } },
  });
  if (existingBenchUsers > 0) {
    throw new Error(
      `Found ${existingBenchUsers} existing ${BENCH_EMAIL_SUFFIX} users. Run --cleanup first.`
    );
  }

  const originalUserCount = await prisma.user.count();
  const originalDoctorCount = await prisma.doctor.count();
  writeState({ originalUserCount, originalDoctorCount });

  console.log(
    `[SEED] Baseline counts -> User: ${originalUserCount}, Doctor: ${originalDoctorCount}`
  );

  const runSalt = Math.floor(Math.random() * 0xffffff);
  const usersData: Array<{
    id: string;
    email: string;
    first_name: string;
    last_name: string;
    externalUserId: string;
    role: string;
  }> = [];

  const doctorsData: Array<{
    id: string;
    userId: string;
    qualification: string[];
    specializations: string[];
    experience: number;
    fees: number;
    awards: string[];
    gender: string;
  }> = [];

  for (let i = 0; i < TOTAL_RECORDS; i++) {
    const userId = generateObjectId(i * 2, runSalt);
    const doctorId = generateObjectId(i * 2 + 1, runSalt);

    const firstName = FIRST_NAMES[i % FIRST_NAMES.length];
    const lastName = LAST_NAMES[Math.floor(i / FIRST_NAMES.length) % LAST_NAMES.length];
    const primarySpec = SPECIALIZATIONS[i % SPECIALIZATIONS.length];
    const secondarySpec = SPECIALIZATIONS[(i + 7) % SPECIALIZATIONS.length];
    const specializations =
      i % 4 === 0 && secondarySpec !== primarySpec
        ? [primarySpec, secondarySpec]
        : [primarySpec];

    usersData.push({
      id: userId,
      email: `bench.doc.${runSalt}.${i}${BENCH_EMAIL_SUFFIX}`,
      first_name: firstName,
      last_name: lastName,
      externalUserId: `bench_ext_${runSalt}_${i}`,
      role: "doctor",
    });

    doctorsData.push({
      id: doctorId,
      userId,
      qualification: QUALIFICATIONS[i % QUALIFICATIONS.length],
      specializations,
      experience: 1 + ((i * 3) % 35),
      fees: FEE_VALUES[i % FEE_VALUES.length],
      awards: [],
      gender: GENDERS[i % GENDERS.length],
    });
  }

  console.log(`[SEED] Inserting ${TOTAL_RECORDS} User records in 2 batches of ${BATCH_SIZE}...`);
  for (let b = 0; b < 2; b++) {
    const slice = usersData.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
    const res = await prisma.user.createMany({ data: slice });
    console.log(`[SEED] User batch ${b + 1}/2 inserted: ${res.count}`);
    await sleep(BATCH_PAUSE_MS);
  }

  console.log(`[SEED] Inserting ${TOTAL_RECORDS} Doctor records in 2 batches of ${BATCH_SIZE}...`);
  for (let b = 0; b < 2; b++) {
    const slice = doctorsData.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
    const res = await prisma.doctor.createMany({ data: slice });
    console.log(`[SEED] Doctor batch ${b + 1}/2 inserted: ${res.count}`);
    if (b === 0) {
      await sleep(BATCH_PAUSE_MS);
    }
  }

  const afterUserCount = await prisma.user.count();
  const afterDoctorCount = await prisma.doctor.count();
  console.log(
    `[SEED] Post-seed counts -> User: ${afterUserCount}, Doctor: ${afterDoctorCount}`
  );
}

async function runExplain(phase: "before" | "after") {
  const { filter, sort } = buildDoctorExplainFilter();

  const rawExplain = (await prisma.$runCommandRaw({
    explain: {
      find: "Doctor",
      filter,
      sort,
    },
    verbosity: "executionStats",
  })) as any;

  const winningPlan = rawExplain?.queryPlanner?.winningPlan ?? {};
  const execStats = rawExplain?.executionStats ?? {};

  const stage: string = winningPlan.stage ?? "UNKNOWN";
  const stageChain = formatPlanStages(winningPlan);
  const totalDocsExamined: number = execStats.totalDocsExamined ?? -1;
  const totalKeysExamined: number = execStats.totalKeysExamined ?? -1;
  const nReturned: number = execStats.nReturned ?? -1;
  const executionTimeMillis: number = execStats.executionTimeMillis ?? -1;

  console.log(`\n=== EXPLAIN RESULTS (${phase.toUpperCase()}) ===`);
  console.log(`Filter: ${JSON.stringify(filter)}`);
  console.log(`Sort:   ${JSON.stringify(sort)}`);
  console.log(`winningPlan.stage:   ${stage}`);
  console.log(`winningPlan chain:   ${stageChain}`);
  console.log(`totalDocsExamined:   ${totalDocsExamined}`);
  console.log(`totalKeysExamined:   ${totalKeysExamined}`);
  console.log(`nReturned:           ${nReturned}`);
  console.log(`executionTimeMillis: ${executionTimeMillis} ms`);

  if (phase === "before") {
    writeState({
      beforeStats: {
        stage,
        stageChain,
        totalDocsExamined,
        totalKeysExamined,
        nReturned,
        executionTimeMillis,
      },
    });
  } else {
    const state = readState();
    const beforeMs = state.beforeStats?.executionTimeMillis;
    const beforeDocs = state.beforeStats?.totalDocsExamined;
    if (typeof beforeMs === "number") {
      const pctDrop =
        beforeMs > 0
          ? (((beforeMs - executionTimeMillis) / beforeMs) * 100).toFixed(2)
          : "N/A (0ms baseline)";
      console.log(`latency drop vs before: ${pctDrop}% (${beforeMs} ms -> ${executionTimeMillis} ms)`);
    }
    if (typeof beforeDocs === "number") {
      const docsDrop =
        beforeDocs > 0
          ? (((beforeDocs - totalDocsExamined) / beforeDocs) * 100).toFixed(2)
          : "N/A";
      console.log(`docs examined drop:     ${docsDrop}% (${beforeDocs} -> ${totalDocsExamined})`);
    }
  }
}

async function cleanup() {
  const benchUsers = await prisma.user.findMany({
    where: { email: { endsWith: BENCH_EMAIL_SUFFIX } },
    select: { id: true },
  });
  const benchUserIds = benchUsers.map((u) => u.id);

  console.log(`[CLEANUP] Found ${benchUserIds.length} ${BENCH_EMAIL_SUFFIX} User records.`);

  if (benchUserIds.length > 0) {
    // Delete Doctors in batches of 5,000 first, then Users
    let deletedDoctors = 0;
    for (let i = 0; i < benchUserIds.length; i += BATCH_SIZE) {
      const chunk = benchUserIds.slice(i, i + BATCH_SIZE);
      const res = await prisma.doctor.deleteMany({
        where: { userId: { in: chunk } },
      });
      deletedDoctors += res.count;
      if (i + BATCH_SIZE < benchUserIds.length) await sleep(BATCH_PAUSE_MS);
    }

    const deletedUsers = await prisma.user.deleteMany({
      where: { email: { endsWith: BENCH_EMAIL_SUFFIX } },
    });

    console.log(
      `[CLEANUP] Deleted ${deletedDoctors} Doctor records and ${deletedUsers.count} User records.`
    );
  }

  const remainingBenchUsers = await prisma.user.count({
    where: { email: { endsWith: BENCH_EMAIL_SUFFIX } },
  });
  const finalUserCount = await prisma.user.count();
  const finalDoctorCount = await prisma.doctor.count();
  const state = readState();

  console.log(`[CLEANUP] Remaining ${BENCH_EMAIL_SUFFIX} users: ${remainingBenchUsers}`);
  console.log(
    `[CLEANUP] Final counts -> User: ${finalUserCount} (expected ${state.originalUserCount ?? "N/A"}), Doctor: ${finalDoctorCount} (expected ${state.originalDoctorCount ?? "N/A"})`
  );

  if (
    typeof state.originalUserCount === "number" &&
    (finalUserCount !== state.originalUserCount ||
      finalDoctorCount !== state.originalDoctorCount)
  ) {
    throw new Error("Document count mismatch after cleanup!");
  }

  if (fs.existsSync(STATE_FILE)) {
    fs.unlinkSync(STATE_FILE);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0];

  if (mode === "--seed") {
    await seed();
  } else if (mode === "--before") {
    await runExplain("before");
  } else if (mode === "--after") {
    await runExplain("after");
  } else if (mode === "--cleanup") {
    await cleanup();
  } else if (mode === "--seed-and-before") {
    await seed();
    await runExplain("before");
  } else {
    console.log(
      "Usage: jiti prisma/seed-benchmark.ts <--seed | --before | --after | --cleanup | --seed-and-before>"
    );
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error("[BENCHMARK_ERROR]", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
