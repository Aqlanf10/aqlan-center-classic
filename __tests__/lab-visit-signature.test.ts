import {describe,it,expect} from "vitest";
import {labVisitSignatureVersion} from "../lib/lab-visit-signature";
import type {ProcedureLine} from "../lib/clinical";
const line: ProcedureLine = {
  id: 1, serviceId: 4, serviceName: "Synthetic crown", category: "crown", toothCode: 27,
  surfaces: null, quantity: 1, unitPriceMinor: 1000, totalMinor: 1000, doctorId: 2, planItemId: null, note: null,
  labWork: {
    intentId: "e3c34bde-57d8-4341-888f-d6d3620c7c96", memberId: "5adea908-5d8d-40ef-a502-e7b38828b08b",
    expectedRevision: 1, groupKind: "single",
    prescription: { partyId: null, shade: "", stumpShade: "", toothNumbers: "", dueDate: "2027-01-10", impressionType: "physical", priority: "normal" },
  },
};
const snapshot={visitId:7,patientId:9,doctorId:2,billingCurrency:"YER",diagnosis:null,treatmentDone:null,procedures:[line]};
describe("laboratory sign review fence",()=>{
 it("is stable across row ordering",()=>{const two={...line,id:2};expect(labVisitSignatureVersion({...snapshot,procedures:[line,two]})).toBe(labVisitSignatureVersion({...snapshot,procedures:[two,line]}));});
 it.each(["id","serviceId","toothCode","quantity","unitPriceMinor","doctorId"] as const)("invalidates changed %s",key=>expect(labVisitSignatureVersion({...snapshot,procedures:[{...line,[key]:Number(line[key])+1}]})).not.toBe(labVisitSignatureVersion(snapshot)));
 it("invalidates intent revision or member changes",()=>{for(const labWork of [{...line.labWork!,expectedRevision:2},{...line.labWork!,memberId:"another"}])expect(labVisitSignatureVersion({...snapshot,procedures:[{...line,labWork}]})).not.toBe(labVisitSignatureVersion(snapshot));});
});
