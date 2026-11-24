import { db } from "../src/lib/db";
import { DEMO_WEB_ACCOUNT, demoSpec, demoStory } from "../src/lib/demo-spec";

async function main() {
  const existing = await db.project.findFirst({ where: { name: "FoodGo (demo)" } });
  if (existing) {
    console.log("Demo project already exists");
    return;
  }
  const project = await db.project.create({ data: { name: "FoodGo (demo)" } });
  await db.module.create({
    data: {
      projectId: project.id,
      name: "Checkout & Payment",
      ...demoStory,
      apiSpec: JSON.stringify(demoSpec, null, 2),
      apiBaseUrl: "http://localhost:3000/api/demo",
    },
  });
  await db.module.create({
    data: {
      projectId: project.id,
      name: "Web: login & pages",
      story: "As a customer, I want to log in on the FoodGo website so that I can see my orders.",
      acceptanceCriteria: "AC1: Email and password are required\nAC2: A wrong password shows an error\nAC3: After login the dashboard lists my orders",
      testData: `email: ${DEMO_WEB_ACCOUNT.email}\npassword: ${DEMO_WEB_ACCOUNT.password}`,
      webUrl: "http://localhost:3000/api/demo/web",
    },
  });
  console.log("Seeded demo project: FoodGo (demo) › Checkout & Payment, Web: login & pages");
}

main().finally(() => db.$disconnect());
